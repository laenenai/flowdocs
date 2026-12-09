import type {CanonicalBlock, CanonicalDocument} from './types.js';

export type CanonicalBlockEntry = {
  block: CanonicalBlock;
  parent: CanonicalBlock | null;
};

function* walkBlocks(
  blocks: CanonicalBlock[],
  parent: CanonicalBlock | null,
): Generator<CanonicalBlockEntry> {
  for (const block of blocks) {
    yield {block, parent};
    if (block.children !== undefined && block.children.length > 0) {
      yield* walkBlocks(block.children, block);
    }
  }
}

/** Walks every block in pre-order, pairing each block with its parent. */
export function* walkCanonicalBlocks(
  document: CanonicalDocument,
): Generator<CanonicalBlockEntry> {
  yield* walkBlocks(document.blocks, null);
}

/** Collects every block id in document order. */
export function canonicalBlockIds(document: CanonicalDocument): string[] {
  return [...walkCanonicalBlocks(document)].map(({block}) => block.id);
}
