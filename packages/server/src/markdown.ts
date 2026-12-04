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
import * as Y from 'yjs';

import {getDevUser, type Actor} from './auth.js';
import {bindHeadlessDocument, createHeadlessEditor} from './editor.js';
import {withDocumentLock} from './locks.js';
import type {TranslationSegment} from './translation-types.js';
import {BlockNotFoundError, type BlockSummary} from './types.js';

type LiveContext = {
  editor: ReturnType<typeof createHeadlessEditor>;
  document: Y.Doc;
  transact: (fn: () => void) => Promise<void>;
};

async function withLiveDocument<T>(
  hocuspocus: Hocuspocus,
  documentId: string,
  fn: (ctx: LiveContext) => T | Promise<T>,
  actor: Actor = getDevUser(),
  skipHistory = false,
): Promise<T> {
  const connection = await hocuspocus.openDirectConnection(documentId, {
    skipHistory,
    user: actor,
  });
  const document = connection.document;
  if (!document) {
    throw new Error(`Document not loaded: ${documentId}`);
  }

  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);

  try {
    return await fn({
      document,
      editor,
      transact: (write) =>
        connection.transact(() => {
          write();
        }),
    });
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
  return withDocumentLock(documentId, () =>
    withLiveDocument(hocuspocus, documentId, ({editor}) =>
      editor.read('latest', () => $blockSummaries()),
    ),
  );
}

export async function readDocumentSegments(
  hocuspocus: Hocuspocus,
  documentId: string,
): Promise<TranslationSegment[]> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(hocuspocus, documentId, ({editor}) =>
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
    ),
  );
}

export async function readBlockMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
): Promise<string> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(hocuspocus, documentId, ({editor}) =>
      editor.read('latest', () => $blockMarkdown($blockById(blockId))),
    ),
  );
}

export async function exportDocumentMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
): Promise<string> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(hocuspocus, documentId, ({editor}) =>
      editor.read('latest', () => $convertToMarkdownString()),
    ),
  );
}

export async function importDocumentMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  markdown: string,
  actor: Actor = getDevUser(),
): Promise<void> {
  await withDocumentLock(documentId, () =>
    withLiveDocument(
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
    ),
  );
}

export async function replaceBlockMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
  markdown: string,
  actor: Actor = getDevUser(),
): Promise<string> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(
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
    ),
  );
}

export async function insertBlocks(
  hocuspocus: Hocuspocus,
  documentId: string,
  markdown: string,
  afterBlockId?: string,
  actor: Actor = getDevUser(),
): Promise<{inserted: number; blockIds: string[]}> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(hocuspocus, documentId, async ({editor, transact}) => {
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
    }, actor),
  );
}

export async function deleteBlock(
  hocuspocus: Hocuspocus,
  documentId: string,
  blockId: string,
  actor: Actor = getDevUser(),
): Promise<void> {
  await withDocumentLock(documentId, () =>
    withLiveDocument(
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
    ),
  );
}

export async function restoreDocumentFromJSON(
  hocuspocus: Hocuspocus,
  documentId: string,
  json: SerializedEditorState,
  actor: Actor = getDevUser(),
): Promise<Uint8Array> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(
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
    ),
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
