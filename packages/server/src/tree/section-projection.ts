import type {Hocuspocus} from '@hocuspocus/server';
import {$getBlockId} from '@lexical/extension';
import {$isLinkNode} from '@lexical/link';
import {
  $isListItemNode,
  $isListNode,
  type ListItemNode,
  type ListNode,
} from '@lexical/list';
import {$isHeadingNode} from '@lexical/rich-text';
import {
  $isTableCellNode,
  $isTableNode,
  $isTableRowNode,
  type TableCellNode,
  type TableNode,
} from '@lexical/table';
import {
  $getRoot,
  $isElementNode,
  $isLineBreakNode,
  $isParagraphNode,
  $isTextNode,
  IS_BOLD,
  IS_CODE,
  IS_HIGHLIGHT,
  IS_ITALIC,
  IS_STRIKETHROUGH,
  IS_SUBSCRIPT,
  IS_SUPERSCRIPT,
  IS_UNDERLINE,
  type LexicalNode,
  type TextFormatType,
} from 'lexical';

import {SERVICE_ACTOR} from '../auth.js';
import {$isHostAnchorNode, type HostAnchorNode} from '../host-anchor-node.js';
import {$isImageNode} from '../image-node.js';
import {withLiveDocument} from '../live-document.js';
import {withDocumentLock} from '../locks.js';
import {$isSectionNode} from '../section-node.js';
import {$walkDocumentBlocks} from '../section-walk.js';
import type {
  BlockProjection,
  ProjectedAnchor,
  ProjectedAsset,
  ProjectedInline,
  ProjectedListItem,
  ProjectedTable,
} from '../templates/types.js';
import * as Y from 'yjs';

import {bindHeadlessDocument, createHeadlessEditor} from '../editor.js';
import {readStoredState} from '../document-store.js';
import {pool} from '../db-pool.js';
import type {SectionSeedBlock} from './section-content.js';

/** Asset hashes come from `document_assets`; this module never touches the DB. */
export type AssetHashLookup =
  | ReadonlyMap<string, string>
  | ((assetId: string) => string | undefined | null);

/** Format names in Lexical's bit order, so the projection is deterministic. */
const FORMAT_BITS: ReadonlyArray<readonly [TextFormatType, number]> = [
  ['bold', IS_BOLD],
  ['italic', IS_ITALIC],
  ['underline', IS_UNDERLINE],
  ['strikethrough', IS_STRIKETHROUGH],
  ['code', IS_CODE],
  ['subscript', IS_SUBSCRIPT],
  ['superscript', IS_SUPERSCRIPT],
  ['highlight', IS_HIGHLIGHT],
];

function formatNames(mask: number): string[] {
  return FORMAT_BITS.filter(([, bit]) => (mask & bit) !== 0).map(
    ([name]) => name,
  );
}

function normalizeText(value: string): string {
  return value.replace(/\r\n?/g, '\n').normalize('NFC');
}

function lookupAssetHash(
  lookup: AssetHashLookup,
  assetId: string,
): string | undefined {
  const sha256 =
    typeof lookup === 'function' ? lookup(assetId) : lookup.get(assetId);
  return typeof sha256 === 'string' ? sha256 : undefined;
}

function headingLevel(tag: string): number {
  const level = Number(tag.slice(1));
  return Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
}

function blockTypeAndAttrs(node: LexicalNode): {
  type: string;
  attrs: Record<string, unknown>;
} {
  if ($isHeadingNode(node)) {
    return {type: 'heading', attrs: {level: headingLevel(node.getTag())}};
  }
  if ($isParagraphNode(node)) {
    return {type: 'paragraph', attrs: {}};
  }
  if ($isListNode(node)) {
    const listType = node.getListType();
    const type =
      listType === 'bullet'
        ? 'bulleted-list'
        : listType === 'number'
          ? 'numbered-list'
          : 'check-list';
    const attrs: Record<string, unknown> = {listType};
    if (listType === 'number') {
      const start = node.getStart();
      if (start !== 1) {
        attrs.start = start;
      }
    }
    return {type, attrs};
  }
  if ($isTableNode(node)) {
    return {type: 'table', attrs: {}};
  }
  // Unknown decorator blocks still get a stable, reviewable type.
  return {type: node.getType(), attrs: {}};
}

/**
 * Text of a non-list block. Images and host anchors carry no text of their
 * own here: their identity is projected through `assets` and `anchors`, and
 * image annotations (alt text) must not affect approvals.
 */
function $inlineText(node: LexicalNode): string {
  if ($isTextNode(node)) {
    return node.getTextContent();
  }
  if ($isLineBreakNode(node)) {
    return '\n';
  }
  if (!$isElementNode(node)) {
    return '';
  }
  if ($isTableNode(node)) {
    return '';
  }
  return node
    .getChildren()
    .map((child) => $inlineText(child))
    .join('');
}

function $listItemLines(item: ListItemNode): string[] {
  const line: string[] = [];
  const nested: string[] = [];
  for (const child of item.getChildren()) {
    if ($isListNode(child)) {
      nested.push(...$listLines(child));
    } else {
      line.push($inlineText(child));
    }
  }
  return [line.join(''), ...nested];
}

function $listLines(list: ListNode): string[] {
  const lines: string[] = [];
  for (const item of list.getChildren()) {
    if ($isListItemNode(item)) {
      lines.push(...$listItemLines(item));
    }
  }
  return lines;
}

function $blockText(node: LexicalNode): string {
  if ($isListNode(node)) {
    return $listLines(node).join('\n');
  }
  if ($isTableNode(node)) {
    return '';
  }
  return $inlineText(node);
}

function $collectFormats(node: LexicalNode, formats: Set<string>): void {
  if ($isTextNode(node)) {
    const mask = node.getFormat();
    for (const [name, bit] of FORMAT_BITS) {
      if ((mask & bit) !== 0) {
        formats.add(name);
      }
    }
    return;
  }
  if ($isElementNode(node)) {
    for (const child of node.getChildren()) {
      $collectFormats(child, formats);
    }
  }
}

/**
 * Ordered inline representation. This is the digest's content binding: text
 * runs keep their own format mask, links keep `href`/`title`, and image/anchor
 * placeholders stay exactly where they appear in the run.
 */
function $inlineNodes(node: LexicalNode): ProjectedInline[] {
  if ($isTextNode(node)) {
    return [
      {
        type: 'text',
        text: normalizeText(node.getTextContent()),
        format: formatNames(node.getFormat()),
      },
    ];
  }
  if ($isLineBreakNode(node)) {
    return [{type: 'linebreak'}];
  }
  if (node.getType() === 'tab') {
    return [{type: 'tab'}];
  }
  if ($isLinkNode(node)) {
    const title = node.getTitle();
    return [
      {
        type: 'link',
        href: node.getURL(),
        title: typeof title === 'string' && title !== '' ? title : null,
        children: node.getChildren().flatMap((child) => $inlineNodes(child)),
      },
    ];
  }
  if ($isImageNode(node)) {
    return [{type: 'image', assetId: node.getAssetId()}];
  }
  if ($isHostAnchorNode(node)) {
    const anchor = $projectAnchor(node);
    return [
      {
        type: 'anchor',
        anchorType: anchor.anchorType,
        ref: anchor.ref,
        label: anchor.label ?? '',
        display: anchor.display ?? '',
      },
    ];
  }
  if ($isElementNode(node)) {
    return node.getChildren().flatMap((child) => $inlineNodes(child));
  }
  const text = node.getTextContent();
  return text === ''
    ? []
    : [{type: 'text', text: normalizeText(text), format: []}];
}

/** Cell content keeps paragraph boundaries so splitting text changes the hash. */
function $cellInline(cell: TableCellNode): ProjectedInline[] {
  const inline: ProjectedInline[] = [];
  const children = cell.getChildren();
  children.forEach((child, index) => {
    if (index > 0) {
      inline.push({type: 'linebreak'});
    }
    inline.push(...$inlineNodes(child));
  });
  return inline;
}

function $collectListItems(
  list: ListNode,
  depth: number,
  items: ProjectedListItem[],
): void {
  for (const child of list.getChildren()) {
    if (!$isListItemNode(child)) {
      continue;
    }
    const inline: ProjectedInline[] = [];
    const nested: ListNode[] = [];
    for (const itemChild of child.getChildren()) {
      if ($isListNode(itemChild)) {
        nested.push(itemChild);
      } else {
        inline.push(...$inlineNodes(itemChild));
      }
    }
    const checked = child.getChecked();
    items.push({
      depth,
      indent: child.getIndent(),
      checked: typeof checked === 'boolean' ? checked : null,
      inline,
    });
    for (const nestedList of nested) {
      $collectListItems(nestedList, depth + 1, items);
    }
  }
}

function $cellText(cell: TableCellNode): string {
  return normalizeText(
    cell
      .getChildren()
      .map((child) => $inlineText(child))
      .join('\n'),
  );
}

/**
 * The first row is the header when its cells say so (Markdown GFM imports do
 * this). Otherwise every row is body data and `columns` stays empty.
 */
function $projectTable(table: TableNode): ProjectedTable {
  const rows: string[][] = [];
  const rowInline: ProjectedInline[][][] = [];
  const rowCellAttrs: Array<Array<{colSpan: number; rowSpan: number; header: boolean}>> = [];
  for (const row of table.getChildren()) {
    if (!$isTableRowNode(row)) {
      continue;
    }
    const cells: string[] = [];
    const cellInline: ProjectedInline[][] = [];
    const cellAttrs: Array<{colSpan: number; rowSpan: number; header: boolean}> = [];
    for (const cell of row.getChildren()) {
      if ($isTableCellNode(cell)) {
        cells.push($cellText(cell));
        cellInline.push($cellInline(cell));
        cellAttrs.push({
          colSpan: cell.getColSpan(),
          rowSpan: cell.getRowSpan(),
          header: cell.hasHeader(),
        });
      }
    }
    rows.push(cells);
    rowInline.push(cellInline);
    rowCellAttrs.push(cellAttrs);
  }

  const first = table.getFirstChild();
  const hasHeader =
    $isTableRowNode(first) &&
    first.getChildren().every(
      (cell) => $isTableCellNode(cell) && cell.hasHeader(),
    );

  return hasHeader
    ? {
        columns: rows[0] ?? [],
        rows: rows.slice(1),
        columnInline: rowInline[0] ?? [],
        rowInline: rowInline.slice(1),
        columnCellAttrs: rowCellAttrs[0] ?? [],
        rowCellAttrs: rowCellAttrs.slice(1),
      }
    : {
        columns: [],
        rows,
        columnInline: [],
        rowInline,
        columnCellAttrs: [],
        rowCellAttrs,
      };
}

function $projectAnchor(node: HostAnchorNode): ProjectedAnchor {
  // Live anchor nodes carry only the render identity today; `pinnedVersion`
  // stays absent until a host attaches and persists one on the node.
  return {
    anchorType: node.getAnchorType(),
    ref: node.getRef(),
    label: node.getLabel(),
    display: node.getDisplay(),
  };
}

function $collectEmbedded(
  node: LexicalNode,
  assets: string[],
  anchors: ProjectedAnchor[],
): void {
  if ($isImageNode(node)) {
    const assetId = node.getAssetId();
    if (assetId !== '') {
      assets.push(assetId);
    }
    return;
  }
  if ($isHostAnchorNode(node)) {
    anchors.push($projectAnchor(node));
    return;
  }
  if ($isElementNode(node)) {
    for (const child of node.getChildren()) {
      $collectEmbedded(child, assets, anchors);
    }
  }
}

export function $projectBlock(
  node: LexicalNode,
  lookup: AssetHashLookup,
): BlockProjection | null {
  const blockId = $getBlockId(node);
  if (blockId === null) {
    return null;
  }

  const {type, attrs} = blockTypeAndAttrs(node);
  const formatSet = new Set<string>();
  $collectFormats(node, formatSet);

  const assetIds: string[] = [];
  const anchors: ProjectedAnchor[] = [];
  $collectEmbedded(node, assetIds, anchors);

  const assets: ProjectedAsset[] = assetIds.map((id) => {
    const sha256 = lookupAssetHash(lookup, id);
    if (sha256 === undefined) {
      throw new Error(`No SHA-256 hash supplied for asset ${id}`);
    }
    return {id, sha256};
  });

  const listItems: ProjectedListItem[] = [];
  if ($isListNode(node)) {
    $collectListItems(node, 0, listItems);
  }

  return {
    blockId,
    type,
    attrs,
    text: normalizeText($blockText(node)),
    format: FORMAT_BITS.map(([name]) => name).filter((name) =>
      formatSet.has(name),
    ),
    inline: $isListNode(node) || $isTableNode(node) ? [] : $inlineNodes(node),
    listItems: $isListNode(node) ? listItems : null,
    table: $isTableNode(node) ? $projectTable(node) : null,
    assets,
    anchors,
  };
}

/** One live section and its ordered blocks. Empty sections are preserved. */
export type ProjectedSection = {
  key: string;
  blocks: BlockProjection[];
};

/**
 * A document projection. `sections` is `null` for a flat (schema-1) document;
 * for a sectioned document it follows the live root section order, while
 * `blocks` is always the flattened live order.
 */
export type ProjectedDocument = {
  sections: ProjectedSection[] | null;
  blocks: BlockProjection[];
};

/**
 * Project the live tree into the canonical, reviewable shape used by approval
 * digests. The live tree is authoritative for section membership: the section
 * wrapper itself is never projected, and a block belongs to the section that
 * contains it, not to its registry row.
 */
export async function projectDocument(
  hocuspocus: Hocuspocus,
  documentId: string,
  assetHashes: AssetHashLookup,
): Promise<ProjectedDocument> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(
      hocuspocus,
      documentId,
      ({editor}) =>
        editor.read('latest', () => {
          // Read the section keys from the live root first so empty sections
          // are part of the projection (and therefore of the digest).
          const sectionKeys: string[] = [];
          for (const node of $getRoot().getChildren()) {
            if ($isSectionNode(node)) {
              sectionKeys.push(node.getSectionKey());
            }
          }

          const blocksBySection = new Map<string, BlockProjection[]>();
          for (const key of sectionKeys) {
            blocksBySection.set(key, []);
          }
          const blocks: BlockProjection[] = [];
          for (const {sectionKey, node} of $walkDocumentBlocks()) {
            const block = $projectBlock(node, assetHashes);
            if (block === null) {
              continue;
            }
            blocks.push(block);
            if (sectionKey !== null) {
              blocksBySection.get(sectionKey)?.push(block);
            }
          }

          return {
            sections:
              sectionKeys.length === 0
                ? null
                : sectionKeys.map((key) => ({
                    key,
                    blocks: blocksBySection.get(key) ?? [],
                  })),
            blocks,
          };
        }),
      SERVICE_ACTOR,
    ),
  );
}

/**
 * Backwards-compatible wrapper for callers that only need the flat list.
 * Order is the live document order; nodes without a block id are skipped
 * because they cannot be approved.
 */
export async function projectBlocks(
  hocuspocus: Hocuspocus,
  documentId: string,
  assetHashes: AssetHashLookup,
): Promise<BlockProjection[]> {
  const projected = await projectDocument(hocuspocus, documentId, assetHashes);
  return projected.blocks;
}

/**
 * Project one section content document, keyed by the live block id. Empty
 * sections do not open a room and project to an empty map. When no Hocuspocus
 * room is supplied (review/transaction paths), the persisted state is read
 * directly under the per-document lock.
 */
export async function projectSectionBlocks(input: {
  contentDocumentId: string;
  blocks: readonly SectionSeedBlock[];
  hocuspocus?: Hocuspocus;
  /** A caller-owned state snapshot; skips the per-document lock and read. */
  state?: Uint8Array;
}): Promise<Map<string, BlockProjection>> {
  if (input.blocks.length === 0) return new Map();
  const emptyAssets = new Map<string, string>();
  if (input.hocuspocus !== undefined) {
    const projected = await projectBlocks(
      input.hocuspocus,
      input.contentDocumentId,
      emptyAssets,
    );
    return new Map(projected.map((block) => [block.blockId, block]));
  }
  const read = async (): Promise<Uint8Array | null> => {
    if (input.state !== undefined) return input.state;
    return withDocumentLock(input.contentDocumentId, async () =>
      readStoredState(input.contentDocumentId, pool),
    );
  };
  const state = await read();
  if (state === null) return new Map();
  const document = new Y.Doc();
  Y.applyUpdate(document, state);
  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, input.contentDocumentId);
  try {
    return editor.read('latest', () => {
      const projected: BlockProjection[] = [];
      for (const node of $getRoot().getChildren()) {
        const block = $projectBlock(node, emptyAssets);
        if (block !== null) projected.push(block);
      }
      return new Map(projected.map((block) => [block.blockId, block]));
    });
  } finally {
    bound.dispose();
    document.destroy();
  }
}
