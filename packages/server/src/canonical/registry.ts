import {$createCodeNode, type CodeNode} from '@lexical/code-core';
import {$createHorizontalRuleNode} from '@lexical/extension';
import {
  $createListItemNode,
  $createListNode,
  $isListNode,
  type ListItemNode,
  type ListNode,
  type ListType,
} from '@lexical/list';
import {
  $createHeadingNode,
  $createQuoteNode,
  type HeadingNode,
  type HeadingTagType,
} from '@lexical/rich-text';
import {
  $createTableCellNode,
  $createTableNode,
  $createTableRowNode,
  TableCellHeaderStates,
  type TableCellNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $isElementNode,
  $isParagraphNode,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';
import type {CanonicalBlock} from 'flowdoc-canonical';

import {CanonicalUnsupportedNodeError} from './errors.js';
import {
  $inlineFromCanonical,
  $inlineToCanonical,
  type CanonicalConversionContext,
} from './inline.js';
import {
  $createHostAnchorNode,
  type HostAnchorNode,
} from '../host-anchor-node.js';
import {
  $blockFromCanonical,
  $blockToCanonical,
  $requireBlockId,
} from './blocks.js';

export type CanonicalBlockHandler = {
  /** Canonical block types this handler produces and hydrates. */
  readonly canonicalTypes: readonly string[];
  toCanonical(
    node: LexicalNode,
    ctx: CanonicalConversionContext,
  ): CanonicalBlock;
  fromCanonical(
    block: CanonicalBlock,
    ctx: CanonicalConversionContext,
  ): LexicalNode;
};

/** Types the inline converter owns; they never appear as blocks. */
export const CANONICAL_INLINE_TYPES: ReadonlySet<string> = new Set([
  'text',
  'linebreak',
  'tab',
  'link',
  'autolink',
  'lce-image',
  'mention',
  'host-anchor',
]);

/** Structural node types that carry no canonical representation. */
export const IGNORED_NODE_TYPES: ReadonlySet<string> = new Set([
  'root',
  'section',
  'artificial',
]);

function elementChildren(node: LexicalNode): LexicalNode[] {
  if (!$isElementNode(node)) {
    throw new CanonicalUnsupportedNodeError(
      node.getType(),
      'block handler received a leaf node',
    );
  }
  return node.getChildren();
}

function inlineChildren(
  node: LexicalNode,
  ctx: CanonicalConversionContext,
): CanonicalBlock['content'] {
  return elementChildren(node).flatMap((child) =>
    $inlineToCanonical(child, ctx),
  );
}

function blockChildren(
  node: LexicalNode,
  ctx: CanonicalConversionContext,
): CanonicalBlock[] {
  return elementChildren(node).map((child) =>
    $blockToCanonical(child, ctx),
  );
}

function headingLevel(tag: HeadingTagType): number {
  return Number(tag.slice(1));
}

function headingTag(level: unknown): HeadingTagType {
  const value = typeof level === 'number' ? level : 1;
  return `h${value}` as HeadingTagType;
}

function canonicalListType(listType: ListType): string {
  switch (listType) {
    case 'number':
      return 'numbered-list';
    case 'check':
      return 'check-list';
    default:
      return 'bulleted-list';
  }
}

function listTypeFromCanonical(block: CanonicalBlock): ListType {
  const declared = block.attrs.listType;
  if (declared === 'number' || declared === 'bullet' || declared === 'check') {
    return declared;
  }
  switch (block.type) {
    case 'numbered-list':
      return 'number';
    case 'check-list':
      return 'check';
    default:
      return 'bullet';
  }
}

const paragraphHandler: CanonicalBlockHandler = {
  canonicalTypes: ['paragraph'],
  toCanonical: (node, ctx) => ({
    id: $requireBlockId(node),
    type: 'paragraph',
    attrs: {},
    content: inlineChildren(node, ctx),
  }),
  fromCanonical: (block, ctx) => {
    const paragraph = $createParagraphNode();
    for (const inline of block.content ?? []) {
      paragraph.append($inlineFromCanonical(inline, ctx));
    }
    return paragraph;
  },
};

const headingHandler: CanonicalBlockHandler = {
  canonicalTypes: ['heading'],
  toCanonical: (node, ctx) => ({
    id: $requireBlockId(node),
    type: 'heading',
    attrs: {level: headingLevel((node as HeadingNode).getTag())},
    content: inlineChildren(node, ctx),
  }),
  fromCanonical: (block, ctx) => {
    const heading = $createHeadingNode(headingTag(block.attrs.level));
    for (const inline of block.content ?? []) {
      heading.append($inlineFromCanonical(inline, ctx));
    }
    return heading;
  },
};

const quoteHandler: CanonicalBlockHandler = {
  canonicalTypes: ['quote'],
  toCanonical: (node, ctx) => ({
    id: $requireBlockId(node),
    type: 'quote',
    attrs: {},
    children: blockChildren(node, ctx),
  }),
  fromCanonical: (block, ctx) => {
    const quote = $createQuoteNode();
    for (const child of block.children ?? []) {
      quote.append($blockFromCanonical(child, ctx));
    }
    return quote;
  },
};

const codeHandler: CanonicalBlockHandler = {
  canonicalTypes: ['code'],
  toCanonical: (node, ctx) => ({
    id: $requireBlockId(node),
    type: 'code',
    attrs: {language: (node as CodeNode).getLanguage() ?? null},
    content: inlineChildren(node, ctx),
  }),
  fromCanonical: (block, ctx) => {
    const language =
      typeof block.attrs.language === 'string' ? block.attrs.language : null;
    const code = $createCodeNode(language);
    for (const inline of block.content ?? []) {
      code.append($inlineFromCanonical(inline, ctx));
    }
    return code;
  },
};

const listHandler: CanonicalBlockHandler = {
  canonicalTypes: ['bulleted-list', 'numbered-list', 'check-list'],
  toCanonical: (node, ctx) => {
    const list = node as ListNode;
    const listType = list.getListType();
    const attrs: Record<string, unknown> = {listType};
    if (listType === 'number' && list.getStart() !== 1) {
      attrs.start = list.getStart();
    }
    return {
      id: $requireBlockId(node),
      type: canonicalListType(listType),
      attrs,
      children: blockChildren(node, ctx),
    };
  },
  fromCanonical: (block, ctx) => {
    const listType = listTypeFromCanonical(block);
    const start =
      listType === 'number' && typeof block.attrs.start === 'number'
        ? block.attrs.start
        : undefined;
    const list = $createListNode(listType, start);
    for (const child of block.children ?? []) {
      list.append($blockFromCanonical(child, ctx));
    }
    return list;
  },
};

const listItemHandler: CanonicalBlockHandler = {
  canonicalTypes: ['list-item'],
  toCanonical: (node, ctx) => {
    const item = node as ListItemNode;
    const content: NonNullable<CanonicalBlock['content']> = [];
    const children: CanonicalBlock[] = [];
    for (const child of elementChildren(node)) {
      if ($isListNode(child)) {
        children.push($blockToCanonical(child, ctx));
      } else {
        content.push(...$inlineToCanonical(child, ctx));
      }
    }
    return {
      id: $requireBlockId(node),
      type: 'list-item',
      attrs: {
        checked: item.getChecked() ?? null,
        value: item.getValue(),
      },
      content,
      ...(children.length > 0 ? {children} : {}),
    };
  },
  fromCanonical: (block, ctx) => {
    const checked = block.attrs.checked;
    const item = $createListItemNode(
      typeof checked === 'boolean' ? checked : undefined,
    );
    if (typeof block.attrs.value === 'number') {
      item.setValue(block.attrs.value);
    }
    for (const inline of block.content ?? []) {
      item.append($inlineFromCanonical(inline, ctx));
    }
    for (const child of block.children ?? []) {
      item.append($blockFromCanonical(child, ctx));
    }
    return item;
  },
};

const tableHandler: CanonicalBlockHandler = {
  canonicalTypes: ['table'],
  toCanonical: (node, ctx) => ({
    id: $requireBlockId(node),
    type: 'table',
    attrs: {},
    children: blockChildren(node, ctx),
  }),
  fromCanonical: (block, ctx) => {
    const table = $createTableNode();
    for (const child of block.children ?? []) {
      table.append($blockFromCanonical(child, ctx));
    }
    return table;
  },
};

const tableRowHandler: CanonicalBlockHandler = {
  canonicalTypes: ['table-row'],
  toCanonical: (node, ctx) => ({
    id: $requireBlockId(node),
    type: 'table-row',
    attrs: {},
    children: blockChildren(node, ctx),
  }),
  fromCanonical: (block, ctx) => {
    const row = $createTableRowNode();
    for (const child of block.children ?? []) {
      row.append($blockFromCanonical(child, ctx));
    }
    return row;
  },
};

/**
 * Lexical normalizes an empty table cell to one empty paragraph. The canonical
 * format spells that cell as `children: []`, so detect the normalized form and
 * collapse it back to an empty child list. This keeps canonical → editor →
 * canonical an identity instead of manufacturing a paragraph with a new id.
 */
function isEmptyTableCell(cell: TableCellNode): boolean {
  const children = cell.getChildren();
  if (children.length !== 1) {
    return false;
  }
  const onlyChild = children[0]!;
  return $isParagraphNode(onlyChild) && onlyChild.getChildrenSize() === 0;
}

const tableCellHandler: CanonicalBlockHandler = {
  canonicalTypes: ['table-cell'],
  toCanonical: (node, ctx) => {
    const cell = node as TableCellNode;
    return {
      id: $requireBlockId(node),
      type: 'table-cell',
      attrs: {
        colSpan: cell.getColSpan(),
        rowSpan: cell.getRowSpan(),
        header: cell.hasHeader(),
      },
      children: isEmptyTableCell(cell) ? [] : blockChildren(node, ctx),
    };
  },
  fromCanonical: (block, ctx) => {
    const colSpan =
      typeof block.attrs.colSpan === 'number' ? block.attrs.colSpan : 1;
    const rowSpan =
      typeof block.attrs.rowSpan === 'number' ? block.attrs.rowSpan : 1;
    const header = block.attrs.header === true;
    const cell = $createTableCellNode(
      header ? TableCellHeaderStates.ROW : TableCellHeaderStates.NO_STATUS,
      colSpan,
    );
    cell.setRowSpan(rowSpan);
    for (const child of block.children ?? []) {
      cell.append($blockFromCanonical(child, ctx));
    }
    if (cell.getChildrenSize() === 0) {
      cell.append($createParagraphNode());
    }
    return cell;
  },
};

const horizontalRuleHandler: CanonicalBlockHandler = {
  canonicalTypes: ['horizontalrule'],
  toCanonical: (node) => ({
    id: $requireBlockId(node),
    type: 'horizontalrule',
    attrs: {},
  }),
  fromCanonical: () => $createHorizontalRuleNode(),
};

const hostAnchorHandler: CanonicalBlockHandler = {
  canonicalTypes: ['host-anchor'],
  toCanonical: (node) => {
    const anchor = node as HostAnchorNode;
    return {
      id: $requireBlockId(node),
      type: 'host-anchor',
      attrs: {
        anchorType: anchor.getAnchorType(),
        ref: anchor.getRef(),
        label: anchor.getLabel(),
        display: 'block',
      },
    };
  },
  fromCanonical: (block) =>
    $createHostAnchorNode({
      anchorType: String(block.attrs.anchorType ?? ''),
      ref: String(block.attrs.ref ?? ''),
      label: String(block.attrs.label ?? ''),
      display: 'block',
    }),
};

export const CANONICAL_BLOCK_HANDLERS: ReadonlyMap<
  string,
  CanonicalBlockHandler
> = new Map([
  ['paragraph', paragraphHandler],
  ['heading', headingHandler],
  ['quote', quoteHandler],
  ['code', codeHandler],
  ['list', listHandler],
  ['listitem', listItemHandler],
  ['table', tableHandler],
  ['tablerow', tableRowHandler],
  ['tablecell', tableCellHandler],
  ['horizontalrule', horizontalRuleHandler],
  ['host-anchor', hostAnchorHandler],
]);

/**
 * Canonical block type to the handler that hydrates it. Derived from the
 * handlers themselves so a handler cannot ship with a canonical type that the
 * hydrator does not know about.
 */
export const CANONICAL_TYPE_HANDLERS: ReadonlyMap<
  string,
  CanonicalBlockHandler
> = new Map(
  [...CANONICAL_BLOCK_HANDLERS.values()].flatMap((handler) =>
    handler.canonicalTypes.map((type) => [type, handler] as const),
  ),
);

/**
 * Fail when a registered node type has no block handler, inline converter, or
 * explicit ignore. This is the guard that keeps the server mirror of the
 * client node set complete.
 */
export function assertCanonicalRegistryComplete(editor: LexicalEditor): void {
  for (const registered of editor._nodes.values()) {
    const type = registered.klass.getType();
    if (
      CANONICAL_BLOCK_HANDLERS.has(type) ||
      CANONICAL_INLINE_TYPES.has(type) ||
      IGNORED_NODE_TYPES.has(type)
    ) {
      continue;
    }
    throw new CanonicalUnsupportedNodeError(
      type,
      'registered without a canonical handler',
    );
  }
}
