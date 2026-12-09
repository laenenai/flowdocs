import {$getBlockId, blockIdState} from '@lexical/extension';
import {$setState, type LexicalNode} from 'lexical';
import type {CanonicalBlock} from 'flowdoc-canonical';

import {
  CanonicalMissingBlockIdError,
  CanonicalUnsupportedNodeError,
} from './errors.js';
import {type CanonicalConversionContext} from './inline.js';
import {
  CANONICAL_BLOCK_HANDLERS,
  CANONICAL_TYPE_HANDLERS,
} from './registry.js';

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
  const handler = CANONICAL_TYPE_HANDLERS.get(block.type);
  if (handler === undefined) {
    throw new CanonicalUnsupportedNodeError(block.type);
  }
  const node = handler.fromCanonical(block, ctx);
  $setState(node, blockIdState, block.id);
  return node;
}
