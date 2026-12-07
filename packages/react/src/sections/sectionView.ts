import {
  $getRoot,
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  type LexicalNode,
} from 'lexical';

import {$isIdentifiedBlock, $isSectionNode, type SectionNode} from './SectionNode';
import {sectionForNode, type SectionPolicyMap} from './policy';

/** One row in the read-only document outline. */
export type OutlineEntry = {
  sectionKey: string;
  label: string;
  /** Direct addressable blocks inside the section, not descendants. */
  blockCount: number;
  /** Omitted when the host supplied no section policy for this section. */
  requiredMet?: number;
  requiredTotal?: number;
};

/** Count the direct addressable block children of a section. */
export function $countSectionBlocks(section: SectionNode): number {
  let count = 0;
  for (const child of section.getChildren()) {
    if ($isIdentifiedBlock(child)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Build the outline in document order. Labels prefer the server projection
 * (which may be localised) and fall back to the section node itself. Progress
 * is copied from the policy rather than recomputed, so the outline and the
 * section chrome cannot disagree.
 */
export function $buildOutlineEntries(
  sections: SectionPolicyMap = {},
): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  for (const child of $getRoot().getChildren()) {
    if (!$isSectionNode(child)) {
      continue;
    }
    const sectionKey = child.getSectionKey();
    const policy = sections[sectionKey];
    entries.push({
      blockCount: $countSectionBlocks(child),
      label:
        policy?.label !== undefined && policy.label !== ''
          ? policy.label
          : child.getLabel() || sectionKey,
      ...(policy !== undefined
        ? {
            requiredMet: policy.requiredMet,
            requiredTotal: policy.requiredTotal,
          }
        : {}),
      sectionKey,
    });
  }
  return entries;
}

function $selectionNode(): LexicalNode | null {
  const selection = $getSelection();
  if ($isRangeSelection(selection)) {
    return selection.anchor.getNode();
  }
  if ($isNodeSelection(selection)) {
    return selection.getNodes()[0] ?? null;
  }
  return null;
}

/**
 * Keep the caret out of hidden content when a section folds. The nearest
 * following visible section wins; otherwise the previous visible section,
 * otherwise the root end. Returns whether the selection changed.
 */
export function $moveSelectionOutOfFoldedSection(
  folded: ReadonlySet<string>,
): boolean {
  const sectionKey = sectionForNode($selectionNode());
  if (sectionKey === null || !folded.has(sectionKey)) {
    return false;
  }

  const sections = $getRoot()
    .getChildren()
    .filter($isSectionNode);
  const index = sections.findIndex(
    (section) => section.getSectionKey() === sectionKey,
  );
  if (index === -1) {
    return false;
  }

  const next = sections
    .slice(index + 1)
    .find((section) => !folded.has(section.getSectionKey()));
  if (next !== undefined) {
    next.selectStart();
    return true;
  }

  const previous = sections
    .slice(0, index)
    .reverse()
    .find((section) => !folded.has(section.getSectionKey()));
  if (previous !== undefined) {
    previous.selectEnd();
    return true;
  }

  // Select at the root's child boundary rather than descending into the last
  // folded section, which is hidden content.
  const root = $getRoot();
  root.select(root.getChildrenSize());
  return true;
}

/** Place the caret in the first block of a section. */
export function $selectSectionStart(sectionKey: string): boolean {
  for (const child of $getRoot().getChildren()) {
    if ($isSectionNode(child) && child.getSectionKey() === sectionKey) {
      child.selectStart();
      return true;
    }
  }
  return false;
}
