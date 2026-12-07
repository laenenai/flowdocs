import {$getBlockId} from '@lexical/extension';
import {$getNodeMarkIDs} from '@lexical/mark';
import {$isElementNode, type LexicalNode} from 'lexical';

import {canMoveBetween, type BlockPolicyMap, type SectionPolicyMap} from './policy';
import {$isSectionNode} from './SectionNode';
import {$walkDocumentBlocks} from './walk';

export type BlockSnapshot = {
  kind: 'block';
  key: string;
  blockId: string | null;
  sectionKey: string | null;
  threadIds: string[];
  /** The block can swap with the previous sibling under the section policy. */
  canMoveUp: boolean;
  /** The block can swap with the next sibling under the section policy. */
  canMoveDown: boolean;
};

export type GutterRow = BlockSnapshot & {
  top: number;
  height: number;
};

function threadIdsForNode(node: LexicalNode): string[] {
  const threadIds = new Set<string>();
  const visit = (current: LexicalNode): void => {
    for (const id of $getNodeMarkIDs(current)) {
      threadIds.add(id);
    }
    if ($isElementNode(current)) {
      for (const child of current.getChildren()) {
        visit(child);
      }
    }
  };
  visit(node);
  return [...threadIds];
}

function sectionKeyOf(node: LexicalNode): string | null {
  let current: LexicalNode | null = node;
  while (current !== null) {
    if ($isSectionNode(current)) {
      return current.getSectionKey();
    }
    current = current.getParent();
  }
  return null;
}

function $canMove(
  node: LexicalNode,
  direction: -1 | 1,
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
): boolean {
  const parent = node.getParent();
  if (parent === null || !$isElementNode(parent)) {
    return false;
  }
  const siblings = parent.getChildren();
  const target = siblings[siblings.indexOf(node) + direction];
  if (target === undefined || $isSectionNode(target)) {
    return false;
  }
  const blockId = $getBlockId(node);
  return canMoveBetween({
    fromSection: sectionKeyOf(node),
    locked: blockId !== null && blocks[blockId]?.locked === true,
    sections,
    toSection: sectionKeyOf(target),
  });
}

/**
 * The gutter shows one row per addressable block. Section headers, approval
 * progress, locks, and the old “Add block” rows belong to the section header
 * and the last block's `+`, not to this overlay.
 */
export function $gutterSnapshots(
  sections: SectionPolicyMap = {},
  blocks: BlockPolicyMap = {},
): BlockSnapshot[] {
  return $walkDocumentBlocks().map(({sectionKey, node}) => ({
    blockId: $getBlockId(node),
    canMoveDown: $canMove(node, 1, sections, blocks),
    canMoveUp: $canMove(node, -1, sections, blocks),
    key: node.getKey(),
    kind: 'block',
    sectionKey,
    threadIds: threadIdsForNode(node),
  }));
}
