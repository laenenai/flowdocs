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
  $isTextNode,
  $parseSerializedNode,
  type ElementNode,
  type LexicalNode,
  type SerializedEditorState,
} from 'lexical';
import type {PoolClient} from 'pg';
import * as Y from 'yjs';

import {getDevUser, type Actor} from './auth.js';
import {pool} from './db-pool.js';
import {bindHeadlessDocument, createHeadlessEditor} from './editor.js';
import {
  assertDocumentBaseCurrent,
  withLiveDocument,
} from './live-document.js';
import {withDocumentLock} from './locks.js';
import {$isSectionNode} from './section-node.js';
import {$walkDocumentBlocks} from './section-walk.js';
import {assertReplacementTextsWithinLimit} from './tree/collaboration-limits.js';
import type {TranslationSegment} from './translation-types.js';
import {blockDigest} from './templates/digest.js';
import {$projectBlock} from './templates/projection.js';
import {recordBlockSection} from './templates/registry.js';
import {BlockNotFoundError, HttpError, type BlockSummary} from './types.js';

// Re-exported for the markdown tests; the implementation lives with the
// shared live-document helper so template callers get the same guard.
export {assertDocumentBaseCurrent};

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
  const summaries: BlockSummary[] = [];
  $walkDocumentBlocks().forEach(({node}, index) => {
    const id = $getBlockId(node);
    if (id) {
      summaries.push({
        id,
        index,
        type: node.getType(),
        text: node.getTextContent(),
      });
    }
  });
  return summaries;
}

/**
 * Flat documents keep the exact lexical serialization. A sectioned document
 * renders each section label as a heading so the Markdown export preserves the
 * review structure the blocks belong to.
 */
function $documentMarkdown(): string {
  const root = $getRoot();
  const sectioned = root.getChildren().some((child) => $isSectionNode(child));
  if (!sectioned) {
    return $convertToMarkdownString();
  }

  const parts: string[] = [];
  const push = (markdown: string): void => {
    if (markdown.trim() !== '') {
      parts.push(markdown);
    }
  };
  for (const child of root.getChildren()) {
    if ($isSectionNode(child)) {
      const label = child.getLabel().trim() || child.getSectionKey();
      push(`## ${label}`);
      for (const block of child.getChildren()) {
        push($blockMarkdown(block));
      }
    } else {
      push($blockMarkdown(child));
    }
  }
  return parts.join('\n\n');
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
        for (const {node} of $walkDocumentBlocks()) {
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
      editor.read('latest', () => $documentMarkdown()),
    ),
  );
}

function sectionedImportError(): HttpError {
  return new HttpError(
    409,
    'Markdown import is not supported for sectioned documents. Edit individual blocks instead.',
    'SectionedDocumentImport',
  );
}

/**
 * Whole-document Markdown import is a flat-document feature. A sectioned
 * document's root children are structural section wrappers, so a root import
 * would delete every section and leave a digest-v2 document permanently
 * unreadable. Reject before touching the live tree.
 */
export async function importDocumentMarkdown(
  hocuspocus: Hocuspocus,
  documentId: string,
  markdown: string,
  actor: Actor = getDevUser(),
): Promise<void> {
  const versions = await pool.query<{digest_version: number}>(
    `SELECT digest_version FROM documents WHERE id = $1`,
    [documentId],
  );
  if (Number(versions.rows[0]?.digest_version ?? 1) === 2) {
    throw sectionedImportError();
  }

  await withDocumentLock(documentId, () =>
    withLiveDocument(
      hocuspocus,
      documentId,
      ({editor, transact}) => {
        const sectioned = editor.read('latest', () =>
          $getRoot()
            .getChildren()
            .some((child) => $isSectionNode(child)),
        );
        if (sectioned) {
          throw sectionedImportError();
        }
        return transact(() => {
          editor.update(
            () => {
              $convertFromMarkdownString(markdown);
            },
            {discrete: true},
          );
        });
      },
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

export type PlannedTextEdit = {
  blockId: string;
  textIndex: number;
  start: number;
  end: number;
  expected: string;
  replacement: string;
};

export type PlannedTextEditResult = {
  replaced: number;
  stale: number;
};

/**
 * Applies a client-planned text replacement to the authoritative headless
 * Lexical tree. The aggregate is measured before a room or any target is
 * touched; client byte estimates deliberately have no place in this API.
 */
export async function replacePlannedTextEdits(
  hocuspocus: Hocuspocus,
  documentId: string,
  edits: readonly PlannedTextEdit[],
  actor: Actor = getDevUser(),
): Promise<PlannedTextEditResult> {
  assertReplacementTextsWithinLimit(edits.map((edit) => edit.replacement));
  return withDocumentLock(documentId, () =>
    withLiveDocument(
      hocuspocus,
      documentId,
      ({editor, transact}) => {
        const result: PlannedTextEditResult = {replaced: 0, stale: 0};
        const byNode = new Map<string, {blockId: string; textIndex: number; edits: PlannedTextEdit[]}>();
        for (const edit of edits) {
          const groupKey = `${edit.blockId}\0${edit.textIndex}`;
          const group = byNode.get(groupKey) ?? {
            blockId: edit.blockId, textIndex: edit.textIndex, edits: [],
          };
          group.edits.push(edit);
          byNode.set(groupKey, group);
        }
        return transact(() => {
          editor.update(() => {
            for (const {blockId, textIndex, edits: nodeEdits} of byNode.values()) {
              const block = $blockById(blockId);
              const node = $isTextNode(block)
                ? (textIndex === 0 ? block : undefined)
                : block.getAllTextNodes()[textIndex];
              if (!$isTextNode(node)) {
                result.stale += nodeEdits.length;
                continue;
              }
              const ordered = [...nodeEdits].sort(
                (left, right) => right.start - left.start || right.end - left.end,
              );
              let text = node.getTextContent();
              for (const edit of ordered) {
                if (
                  edit.start < 0 || edit.end > text.length || edit.start > edit.end ||
                  text.slice(edit.start, edit.end) !== edit.expected
                ) {
                  result.stale += 1;
                  continue;
                }
                text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
                result.replaced += 1;
              }
              if (text !== node.getTextContent()) node.setTextContent(text);
            }
          }, {discrete: true});
        }).then(() => result);
      },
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
      let insertedKeys: string[] = [];

      await transact(() => {
        editor.update(
          () => {
            const nodes = $generateNodesFromMarkdownString(markdown);
            if (nodes.length === 0) {
              insertedKeys = [];
              return;
            }
            insertedKeys = nodes.map((node) => node.getKey());

            if (afterBlockId) {
              const anchor = $blockById(afterBlockId);
              let previous: LexicalNode = anchor;
              for (const node of nodes) {
                previous.insertAfter(node);
                previous = node;
              }
              return;
            }

            // Appending without a target stays inside the document's structure:
            // a sectioned document appends into its last section so a root-level
            // block (outside the digest) is never created.
            const root = $getRoot();
            const sections = root
              .getChildren()
              .filter((child) => $isSectionNode(child));
            const container: ElementNode =
              sections.length > 0 ? sections[sections.length - 1]! : root;
            for (const node of nodes) {
              container.append(node);
            }
          },
          {discrete: true},
        );
      });

      const blockIds = editor.read('latest', () => {
        const idByKey = new Map<string, string>();
        for (const {node} of $walkDocumentBlocks()) {
          const id = $getBlockId(node);
          if (id) {
            idByKey.set(node.getKey(), id);
          }
        }
        return insertedKeys
          .map((key) => idByKey.get(key))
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
      async ({editor, transact}) => {
        let removedSectionKey: string | null | undefined;
        await transact(() => {
          editor.update(
            () => {
              const entry = $walkDocumentBlocks().find(
                ({node}) => $getBlockId(node) === blockId,
              );
              removedSectionKey = entry?.sectionKey;
              const block = $blockById(blockId);
              block.remove();
              if ($getRoot().getChildrenSize() === 0) {
                $getRoot().append($createParagraphNode());
              }
            },
            {discrete: true},
          );
        });
        // Persist the section the block left. A later restore reads the
        // registry hint and must put the block back where it was deleted from,
        // not the section it had when the template seeded it.
        if (removedSectionKey !== undefined) {
          await recordBlockSection(documentId, blockId, removedSectionKey);
        }
      },
      actor,
    ),
  );
}

type RestoreGuard = {
  digestVersion: number;
  lockedBlockIds: string[];
};

async function loadRestoreGuard(
  documentId: string,
  client: Pick<PoolClient, 'query'>,
): Promise<RestoreGuard> {
  const [versions, locks] = await Promise.all([
    client.query<{digest_version: number}>(
      `SELECT digest_version FROM documents WHERE id = $1`,
      [documentId],
    ),
    client.query<{block_id: string}>(
      `SELECT block_id FROM document_blocks
        WHERE document_id = $1 AND locked = true`,
      [documentId],
    ),
  ]);
  return {
    digestVersion: Number(versions.rows[0]?.digest_version ?? 1),
    lockedBlockIds: locks.rows.map((row) => row.block_id),
  };
}

/** Serialized block ids live in the `$` NodeState object, when present. */
function serializedBlockId(node: unknown): string | null {
  const state = (node as {$?: {blockId?: unknown}} | null)?.$;
  return typeof state?.blockId === 'string' ? state.blockId : null;
}

function sectionKeysOf(json: SerializedEditorState): string[] {
  return json.root.children
    .filter((child) => child.type === 'section')
    .map((child) => (child as {sectionKey?: unknown}).sectionKey)
    .filter((key): key is string => typeof key === 'string');
}

function sameSectionKeys(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const rightSet = new Set(right);
  return left.every((key) => rightSet.has(key));
}

/**
 * Apply a validated history snapshot. A restore is a structural change, not a
 * block edit, so it must not bypass the two policies the block routes enforce:
 * section membership stays intact, and a locked block cannot change without an
 * audited unlock.
 */
export async function restoreDocumentFromJSON(
  hocuspocus: Hocuspocus,
  documentId: string,
  json: SerializedEditorState,
  actor: Actor = getDevUser(),
): Promise<Uint8Array> {
  return withDocumentLock(documentId, async () => {
    return withLiveDocument(
      hocuspocus,
      documentId,
      async ({document, editor, transact, client}) => {
        // Read the guard on the client held by the document agent lock, so a
        // concurrent unlock/create on another instance cannot slip between
        // the policy check and the restore.
        const guard = await loadRestoreGuard(documentId, client);
        await transact(() => {
          editor.update(
            () => {
              // The live tree is authoritative for current membership.
              const currentSectionKeys = $getRoot()
                .getChildren()
                .filter((child) => $isSectionNode(child))
                .map((child) => child.getSectionKey());
              const targetSectionKeys = sectionKeysOf(json);
              if (
                (currentSectionKeys.length > 0 ||
                  targetSectionKeys.length > 0) &&
                !sameSectionKeys(currentSectionKeys, targetSectionKeys)
              ) {
                throw new HttpError(
                  409,
                  'This version has a different section structure. Restoring it would replace the live sections.',
                  'SectionStructureMismatch',
                );
              }

              const lookup = (assetId: string): string => assetId;
              const currentDigestByBlockId = new Map<string, string>();
              for (const {sectionKey, node} of $walkDocumentBlocks()) {
                const blockId = $getBlockId(node);
                if (!blockId) {
                  continue;
                }
                const projection = $projectBlock(node, lookup);
                if (projection !== null) {
                  currentDigestByBlockId.set(
                    blockId,
                    blockDigest(
                      projection,
                      guard.digestVersion === 2 ? sectionKey : null,
                    ),
                  );
                }
              }

              const targetDigestByBlockId = new Map<string, string>();
              const targetNodes: LexicalNode[] = [];
              for (const child of json.root.children) {
                const node = $parseSerializedNode(child);
                targetNodes.push(node);
                if ($isSectionNode(node)) {
                  const sectionKey = node.getSectionKey();
                  for (const blockNode of node.getChildren()) {
                    const blockId =
                      $getBlockId(blockNode) ?? serializedBlockId(blockNode);
                    if (!blockId) {
                      continue;
                    }
                    const projection = $projectBlock(blockNode, lookup);
                    if (projection !== null) {
                      targetDigestByBlockId.set(
                        blockId,
                        blockDigest(
                          projection,
                          guard.digestVersion === 2 ? sectionKey : null,
                        ),
                      );
                    }
                  }
                } else {
                  const blockId =
                    $getBlockId(node) ?? serializedBlockId(child);
                  if (!blockId) {
                    continue;
                  }
                  const projection = $projectBlock(node, lookup);
                  if (projection !== null) {
                    targetDigestByBlockId.set(
                      blockId,
                      blockDigest(projection, null),
                    );
                  }
                }
              }

              const changedLocked = guard.lockedBlockIds.filter(
                (blockId) =>
                  currentDigestByBlockId.get(blockId) !==
                  targetDigestByBlockId.get(blockId),
              );
              if (changedLocked.length > 0) {
                throw new HttpError(
                  409,
                  `Restoring this version would change locked block${
                    changedLocked.length === 1 ? '' : 's'
                  }: ${changedLocked.join(', ')}. Unlock them first; the unlock is audited.`,
                  'LockedBlockRestore',
                  {blockIds: changedLocked},
                );
              }

              const root = $getRoot();
              root.clear();
              for (const node of targetNodes) {
                root.append(node);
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
  });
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
    return editor.read('latest', () => $documentMarkdown());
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
