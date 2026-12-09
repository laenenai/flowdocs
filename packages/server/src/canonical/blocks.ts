import {$getBlockId, blockIdState} from '@lexical/extension';
import {$setState, type LexicalNode} from 'lexical';
import type {CanonicalBlock} from 'flowdoc-canonical';

import {
  CanonicalMissingBlockIdError,
  CanonicalUnsupportedNodeError,
} from './errors.js';
import {type CanonicalConversionContext} from './inline.js';
import {CANONICAL_BLOCK_HANDLERS} from './registry.js';

/** Canonical block type to the Lexical type whose handler builds it. */
const CANONICAL_TYPE_TO_LEXICAL: Readonly<Record<string, string>> = {
  'bulleted-list': 'list',
  'check-list': 'list',
  code: 'code',
  heading: 'heading',
  'host-anchor': 'host-anchor',
  horizontalrule: 'horizontalrule',
  'list-item': 'listitem',
  'numbered-list': 'list',
  paragraph: 'paragraph',
  quote: 'quote',
  table: 'table',
  'table-cell': 'tablecell',
  'table-row': 'tablerow',
};

/**
 * Return a block's stable id, or throw when the node has none. Block ids are
 * never generated here: an unnamed block is a document bug.
 */
export function $requireBlockId(node: LexicalNode): string {
  const id = $getBlockId(node);
  if (id === null) {
    throw new CanonicalMissingBlockIdError(node.getType());
  }
  return id;
}

/**
 * Convert one Lexical block node into the canonical block format. Unknown
 * block types keep their full Lexical JSON in `meta.lexical` so a consumer can
 * preserve them, but their ids still have to exist.
 */
export function $blockToCanonical(
  node: LexicalNode,
  ctx: CanonicalConversionContext,
): CanonicalBlock {
  const id = $requireBlockId(node);
  const handler = CANONICAL_BLOCK_HANDLERS.get(node.getType());
  if (handler === undefined) {
    return {
      id,
      type: node.getType(),
      attrs: {},
      meta: {lexical: node.exportJSON()},
    };
  }
  return handler.toCanonical(node, ctx);
}

/**
 * Build a Lexical block from a canonical block. An unknown type fails loudly
 * instead of producing a partial document.
 */
export function $blockFromCanonical(
  block: CanonicalBlock,
  ctx: CanonicalConversionContext,
): LexicalNode {
  const lexicalType = CANONICAL_TYPE_TO_LEXICAL[block.type];
  const handler =
    lexicalType === undefined
      ? undefined
      : CANONICAL_BLOCK_HANDLERS.get(lexicalType);
  if (handler === undefined) {
    throw new CanonicalUnsupportedNodeError(block.type);
  }
  const node = handler.fromCanonical(block, ctx);
  $setState(node, blockIdState, block.id);
  return node;
}
