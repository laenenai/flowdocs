import {$getBlockId} from '@lexical/extension';
import {$getNodeMarkIDs} from '@lexical/mark';
import {
  $getNodeByKey,
  $getRoot,
  $isElementNode,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';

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

/** A writable section with no blocks needs its own way to create the first. */
export type EmptySectionSnapshot = {
  kind: 'empty';
  key: string;
  sectionKey: string;
  sectionNodeKey: string;
  label: string;
};

export type GutterSnapshot = BlockSnapshot | EmptySectionSnapshot;

export type GutterRow = GutterSnapshot & {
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
 * Swap a block with its previous or next sibling. Call inside an editor
 * update. Returns false when the move is not allowed, so both the chip and
 * the keyboard command share one rule.
 */
export function $moveBlockBy(
  blockKey: string,
  direction: -1 | 1,
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
): boolean {
  const node = $getNodeByKey(blockKey);
  const parent = node?.getParent() ?? null;
  if (!node || parent === null || !$isElementNode(parent)) {
    return false;
  }
  const siblings = parent.getChildren();
  const target = siblings[siblings.indexOf(node) + direction];
  if (target === undefined || $isSectionNode(target)) {
    return false;
  }
  const blockId = $getBlockId(node);
  if (
    !canMoveBetween({
      fromSection: sectionKeyOf(node),
      locked: blockId !== null && blocks[blockId]?.locked === true,
      sections,
      toSection: sectionKeyOf(target),
    })
  ) {
    return false;
  }
  node.remove();
  if (direction < 0) {
    target.insertBefore(node);
  } else {
    target.insertAfter(node);
  }
  return true;
}

/** Move a block by key; returns whether the document changed. */
export function moveBlockBy(
  editor: LexicalEditor,
  blockKey: string,
  direction: -1 | 1,
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
): boolean {
  let moved = false;
  editor.update(
    () => {
      moved = $moveBlockBy(blockKey, direction, sections, blocks);
    },
    {discrete: true},
  );
  return moved;
}

/**
 * The gutter shows one row per addressable block, plus a row for a writable
 * section that has no blocks (otherwise it could never get its first one).
 * Section headers, approval progress, and locks belong to the section header.
 */
export function $gutterSnapshots(
  sections: SectionPolicyMap = {},
  blocks: BlockPolicyMap = {},
): GutterSnapshot[] {
  const blocksBySection = new Map<string, BlockSnapshot[]>();
  const looseBlocks: BlockSnapshot[] = [];

  for (const {sectionKey, node} of $walkDocumentBlocks()) {
    const snapshot: BlockSnapshot = {
      blockId: $getBlockId(node),
      canMoveDown: $canMove(node, 1, sections, blocks),
      canMoveUp: $canMove(node, -1, sections, blocks),
      key: node.getKey(),
      kind: 'block',
      sectionKey,
      threadIds: threadIdsForNode(node),
    };
    if (sectionKey === null) {
      looseBlocks.push(snapshot);
    } else {
      const list = blocksBySection.get(sectionKey) ?? [];
      list.push(snapshot);
      blocksBySection.set(sectionKey, list);
    }
  }

  const snapshots: GutterSnapshot[] = [];
  for (const child of $getRoot().getChildren()) {
    if (!$isSectionNode(child)) {
      continue;
    }
    const sectionKey = child.getSectionKey();
    const sectionBlocks = blocksBySection.get(sectionKey) ?? [];
    if (
      sectionBlocks.length === 0 &&
      sections[sectionKey]?.capabilities.write === true
    ) {
      snapshots.push({
        key: `empty:${child.getKey()}`,
        kind: 'empty',
        label: sections[sectionKey]?.label ?? sectionKey,
        sectionKey,
        sectionNodeKey: child.getKey(),
      });
      continue;
    }
    snapshots.push(...sectionBlocks);
  }
  snapshots.push(...looseBlocks);
  return snapshots;
}
