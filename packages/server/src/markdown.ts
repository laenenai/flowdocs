import type {Hocuspocus} from '@hocuspocus/server';
import {$getBlockById, $getBlockId} from '@lexical/extension';
import {
  $convertFromMarkdownString,
  $convertSelectionToMarkdownString,
  $convertToMarkdownString,
  $generateNodesFromMarkdownString,
} from '@lexical/mdast';
import {
  $createParagraphNode,
  $createRangeSelection,
  $getRoot,
  $isElementNode,
  $parseSerializedNode,
  type ElementNode,
  type LexicalNode,
  type SerializedEditorState,
} from 'lexical';
import type {PoolClient} from 'pg';
import * as Y from 'yjs';

import {getDevUser, type Actor} from './auth.js';
import {
  DocumentLockTimeoutError,
  withAgentDocumentLock,
} from './document-locks.js';
import {stateVectorOf} from './document-state.js';
import {readStoredState} from './document-store.js';
import {bindHeadlessDocument, createHeadlessEditor} from './editor.js';
import type {TranslationSegment} from './translation-types.js';
import {BlockNotFoundError, HttpError, type BlockSummary} from './types.js';

type LiveContext = {
  editor: ReturnType<typeof createHeadlessEditor>;
  document: Y.Doc;
  transact: (fn: () => void) => Promise<void>;
};

/**
 * Guards a destructive edit against a live room that is still catching up.
 *
 * `openDirectConnection` resolves once the room is loaded, but on a
 * multi-instance deployment the latest persisted state may still be in
 * flight (peer initial sync, or a snapshot another instance stored after
 * this room loaded). The live room's state vector must therefore cover
 * every client clock in the latest stored state; a write against a room
 * that is missing persisted content would silently drop it. When the room
 * cannot confirm a current base the caller disconnects it and the client
 * retries.
 *
 * The stored state is read on the caller's client — the one held by the
 * agent lock — so the check never needs a second checkout from the shared
 * pool (with waiting agents holding every client, a second checkout would
 * deadlock the instance).
 */
export async function assertDocumentBaseCurrent(input: {
  documentId: string;
  document: Y.Doc;
  client: Pick<PoolClient, 'query'>;
}): Promise<void> {
  const stored = await readStoredState(input.documentId, input.client);
  if (stored === null) {
    // Nothing persisted yet: any live room is a current base.
    return;
  }
  const live = Y.decodeStateVector(Y.encodeStateVector(input.document));
  const persisted = Y.decodeStateVector(stateVectorOf(stored));
  for (const [client, clock] of persisted) {
    if ((live.get(client) ?? 0) < clock) {
      throw new HttpError(
        503,
        'Document is syncing; retry',
        'DocumentSyncPending',
      );
    }
  }
}

async function withLiveDocument<T>(
  hocuspocus: Hocuspocus,
  documentId: string,
  fn: (ctx: LiveContext) => T | Promise<T>,
  actor: Actor = getDevUser(),
  skipHistory = false,
): Promise<T> {
  // The Postgres agent lock serializes this path against agent writes on
  // every other instance; the old in-process chain could only serialize
  // calls within one process. A lock timeout is busy, not failed: surface
  // it as a retryable 503 so the API never reports an internal error for
  // plain contention.
  //
  // ORDERING (pool-deadlock fix): the room is opened — and, for a
  // non-resident document, LOADED — before the lock checks out its pool
  // client. The Hocuspocus database fetch performs its own pool checkout;
  // with the load inside the lock, DB_POOL_MAX cold agent sessions wedge
  // the whole pool permanently: every lock holder waits for a second
  // checkout that only another lock holder's release can satisfy.
  //
  // Loading before the lock does not weaken the serialization guarantee.
  // The lock exists to protect the read-check-write window, and that
  // window is unchanged: the base check reads the stored state on the
  // lock-held client and the mutation runs inside the same lock hold, so
  // no second agent write can interleave between them (a peer that opens
  // its connection while we wait still cannot transact until it holds
  // the lock itself). A room can only gain content while it is open —
  // concurrent room updates are CRDT merges — so a room loaded before the
  // lock is at least as current as one loaded under it, and a room that
  // cannot cover the lock-time stored state is still rejected by the
  // base check with the same retryable 503.
  const connection = await hocuspocus.openDirectConnection(documentId, {
    skipHistory,
    user: actor,
  });
  const document = connection.document;
  if (!document) {
    // A failed load must not leak the direct connection.
    await connection.disconnect({unloadImmediately: false});
    throw new Error(`Document not loaded: ${documentId}`);
  }

  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);

  try {
    try {
      return await withAgentDocumentLock(documentId, async (client) => {
        await assertDocumentBaseCurrent({documentId, document, client});
        return await fn({
          document,
          editor,
          transact: (write) =>
            connection.transact(() => {
              write();
            }),
        });
      });
    } catch (error) {
      if (error instanceof DocumentLockTimeoutError) {
        throw new HttpError(
          503,
          'Document is busy; retry',
          'DocumentLockTimeout',
        );
      }
      throw error;
    }
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}

function $blockById(blockId: string): ElementNode {
  const node = $getBlockById(blockId);
  if (!node) {
    throw new BlockNotFoundError(blockId);
  }
  return node as ElementNode;
}

function $replaceBlockWithNodes(block: ElementNode, nodes: LexicalNode[]): void {
  if (nodes.length === 0) {
    block.remove();
    if ($getRoot().getChildrenSize() === 0) {
      $getRoot().append($createParagraphNode());
    }
    return;
  }
  block.replace(nodes[0]);
  let previous = nodes[0];
  for (const node of nodes.slice(1)) {
    previous.insertAfter(node);
    previous = node;
  }
}

function $blockMarkdown(block: LexicalNode): string {
  // Decorator blocks (for example host anchors) have no element children and
  // cannot be used as an element selection point. Their text content is the
  // safe translation/export fallback.
  if (!$isElementNode(block)) {
    return block.getTextContent();
  }
  // `$convertToMarkdownString(node)` exports a node's children, not the node
  // itself, so heading/list/table markers are lost. A selection covering the
  // block keeps the block syntax.
  const selection = $createRangeSelection();
  selection.anchor.set(block.getKey(), 0, 'element');
  selection.focus.set(block.getKey(), block.getChildrenSize(), 'element');
  return $convertSelectionToMarkdownString(selection);
}

function $blockSummaries(): BlockSummary[] {
  return $getRoot()
    .getChildren()
    .map((node, index) => {
      const id = $getBlockId(node);
      return id
        ? {
            id,
            index,
            type: node.getType(),
            text: node.getTextContent(),
          }
        : null;
    })
    .filter((block): block is BlockSummary => block !== null);
}

export async function listBlocks(
  hocuspocus: Hocuspocus,
  documentId: string,
): Promise<BlockSummary[]> {
  return withLiveDocument(hocuspocus, documentId, ({editor}) =>
    editor.read('latest', () => $blockSummaries()),
  );
}

export async function readDocumentSegments(
  hocuspocus: Hocuspocus,
  documentId: string,
): Promise<TranslationSegment[]> {
  return withLiveDocument(hocuspocus, documentId, ({editor}) =>
    editor.read('latest', () => {
      const segments: TranslationSegment[] = [];
      for (const node of $getRoot().getChildren()) {
        const blockId = $getBlockId(node);
        if (blockId) {
          segments.push({
            blockId,
            markdown: $blockMarkdown(node),
          });
        }
      }
      return segments;
    }),
  );
}

export async function readBlockMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
): Promise<string> {
  return withLiveDocument(hocuspocus, documentId, ({editor}) =>
    editor.read('latest', () => $blockMarkdown($blockById(blockId))),
  );
}

export async function exportDocumentMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
): Promise<string> {
  return withLiveDocument(hocuspocus, documentId, ({editor}) =>
    editor.read('latest', () => $convertToMarkdownString()),
  );
}

export async function importDocumentMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  markdown: string,
  actor: Actor = getDevUser(),
): Promise<void> {
  await withLiveDocument(
    hocuspocus,
    documentId,
    ({editor, transact}) =>
      transact(() => {
        editor.update(
          () => {
            $convertFromMarkdownString(markdown);
          },
          {discrete: true},
        );
      }),
    actor,
  );
}

export async function replaceBlockMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
  markdown: string,
  actor: Actor = getDevUser(),
): Promise<string> {
  return withLiveDocument(
    hocuspocus,
    documentId,
    ({editor, transact}) =>
      transact(() => {
        editor.update(
          () => {
            const block = $blockById(blockId);
            const nodes = $generateNodesFromMarkdownString(markdown);
            $replaceBlockWithNodes(block, nodes);
          },
          {discrete: true},
        );
      }).then(() => blockId),
    actor,
  );
}

export async function insertBlocks(
  hocuspocus: Hocuspocus,
  documentId: string,
  markdown: string,
  afterBlockId?: string,
  actor: Actor = getDevUser(),
): Promise<{inserted: number; blockIds: string[]}> {
  return withLiveDocument(hocuspocus, documentId, async ({editor, transact}) => {
    let startIndex = editor.read('latest', () => $getRoot().getChildrenSize());
    let insertedCount = 0;

    await transact(() => {
      editor.update(
        () => {
          const nodes = $generateNodesFromMarkdownString(markdown);
          insertedCount = nodes.length;
          if (nodes.length === 0) {
            return;
          }

          if (afterBlockId) {
            const anchor = $blockById(afterBlockId);
            startIndex = anchor.getIndexWithinParent() + 1;
            let previous: LexicalNode = anchor;
            for (const node of nodes) {
              previous.insertAfter(node);
              previous = node;
            }
            return;
          }

          const root = $getRoot();
          startIndex = root.getChildrenSize();
          for (const node of nodes) {
            root.append(node);
          }
        },
        {discrete: true},
      );
    });

    const blockIds = editor.read('latest', () => {
      return $getRoot()
        .getChildren()
        .slice(startIndex, startIndex + insertedCount)
        .map((node) => $getBlockId(node))
        .filter((id): id is string => Boolean(id));
    });

    return {inserted: blockIds.length, blockIds};
  }, actor);
}

export async function deleteBlock(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
  actor: Actor = getDevUser(),
): Promise<void> {
  await withLiveDocument(
    hocuspocus,
    documentId,
    ({editor, transact}) =>
      transact(() => {
        editor.update(
          () => {
            const block = $blockById(blockId);
            block.remove();
            if ($getRoot().getChildrenSize() === 0) {
              $getRoot().append($createParagraphNode());
            }
          },
          {discrete: true},
        );
      }),
    actor,
  );
}

export async function restoreDocumentFromJSON(
  hocuspocus: Hocuspocus,
  documentId: string,
  json: SerializedEditorState,
  actor: Actor = getDevUser(),
): Promise<Uint8Array> {
  return withLiveDocument(
    hocuspocus,
    documentId,
    async ({document, editor, transact}) => {
      await transact(() => {
        editor.update(
          () => {
            const root = $getRoot();
            root.clear();
            for (const child of json.root.children) {
              root.append($parseSerializedNode(child));
            }
            if (root.getChildrenSize() === 0) {
              root.append($createParagraphNode());
            }
          },
          {discrete: true},
        );
      });
      // Capture the live state (not the archived bytes): a restore adds
      // Yjs history/clocks even when the visible content is identical.
      return Y.encodeStateAsUpdate(document);
    },
    actor,
    true,
  );
}

// Exported for unit tests and for a future import/seed pipeline.
export function createYStateFromMarkdown(markdown: string): Uint8Array {
  const doc = new Y.Doc();
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'markdown-import');

  try {
    editor.update(
      () => {
        $convertFromMarkdownString(markdown);
      },
      {discrete: true},
    );
    return Y.encodeStateAsUpdate(doc);
  } finally {
    bound.dispose();
  }
}

export function markdownFromYState(state: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'markdown-export');

  try {
    return editor.read('latest', () => $convertToMarkdownString());
  } finally {
    bound.dispose();
  }
}

export function blocksFromYState(state: Uint8Array): BlockSummary[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, doc, 'block-list');

  try {
    return editor.read('latest', () => $blockSummaries());
  } finally {
    bound.dispose();
  }
}
