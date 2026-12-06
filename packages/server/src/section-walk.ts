import {$getRoot, type LexicalNode} from 'lexical';

import {$isSectionNode} from './section-node.js';

export type DocumentBlock = {
  sectionKey: string | null;
  node: LexicalNode;
};

/**
 * Flatten the document into the blocks a caller can address. Root-level
 * blocks belong to no section; blocks inside a `SectionNode` inherit its key.
 * The section wrapper itself is never yielded.
 */
export function $walkDocumentBlocks(): DocumentBlock[] {
  const blocks: DocumentBlock[] = [];
  for (const child of $getRoot().getChildren()) {
    if ($isSectionNode(child)) {
      const sectionKey = child.getSectionKey();
      for (const node of child.getChildren()) {
        blocks.push({sectionKey, node});
      }
    } else {
      blocks.push({sectionKey: null, node: child});
    }
  }
  return blocks;
}
