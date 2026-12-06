import type {Hocuspocus} from '@hocuspocus/server';
import {$getBlockId} from '@lexical/extension';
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

import {$isHostAnchorNode, type HostAnchorNode} from '../host-anchor-node.js';
import {$isImageNode} from '../image-node.js';
import {withLiveDocument} from '../live-document.js';
import {withDocumentLock} from '../locks.js';
import type {
  BlockProjection,
  ProjectedAnchor,
  ProjectedAsset,
  ProjectedTable,
} from './types.js';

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
    return {type, attrs: {listType}};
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
  for (const row of table.getChildren()) {
    if (!$isTableRowNode(row)) {
      continue;
    }
    const cells: string[] = [];
    for (const cell of row.getChildren()) {
      if ($isTableCellNode(cell)) {
        cells.push($cellText(cell));
      }
    }
    rows.push(cells);
  }

  const first = table.getFirstChild();
  const hasHeader =
    $isTableRowNode(first) &&
    first.getChildren().every(
      (cell) => $isTableCellNode(cell) && cell.hasHeader(),
    );

  return hasHeader
    ? {columns: rows[0] ?? [], rows: rows.slice(1)}
    : {columns: [], rows};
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

function $projectBlock(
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

  return {
    blockId,
    type,
    attrs,
    text: normalizeText($blockText(node)),
    format: FORMAT_BITS.map(([name]) => name).filter((name) =>
      formatSet.has(name),
    ),
    table: $isTableNode(node) ? $projectTable(node) : null,
    assets,
    anchors,
  };
}

/**
 * Project every live root block into the canonical, reviewable shape used by
 * approval digests. Order is the live root order; nodes without a block id are
 * skipped because they cannot be approved.
 */
export async function projectBlocks(
  hocuspocus: Hocuspocus,
  documentId: string,
  assetHashes: AssetHashLookup,
): Promise<BlockProjection[]> {
  return withDocumentLock(documentId, () =>
    withLiveDocument(
      hocuspocus,
      documentId,
      ({editor}) =>
        editor.read('latest', () => {
          const blocks: BlockProjection[] = [];
          for (const node of $getRoot().getChildren()) {
            const block = $projectBlock(node, assetHashes);
            if (block !== null) {
              blocks.push(block);
            }
          }
          return blocks;
        }),
    ),
  );
}
