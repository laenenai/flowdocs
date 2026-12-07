import {$getRoot, type LexicalNode} from 'lexical';

import {$isSectionNode} from './SectionNode';

/** The capabilities the caller holds on one section; mirrors the server. */
export type SectionCapabilities = {
  read: boolean;
  comment: boolean;
  write: boolean;
  review: boolean;
};

/**
 * The editor-facing projection of one section. It carries the display chrome
 * (label/instructions), the caller's capabilities, and the required-block
 * progress the header summarises. The server remains the authority; this shape
 * only drives UX.
 */
export type SectionPolicy = {
  key: string;
  label: string;
  instructions: string | null;
  capabilities: SectionCapabilities;
  canUnlock: boolean;
  requiredTotal: number;
  requiredMet: number;
};

export type SectionPolicyMap = Record<string, SectionPolicy>;

/** The editor-facing lock and instruction state of one addressable block. */
export type BlockPolicy = {
  blockId: string;
  label: string;
  instructions: string | null;
  locked: boolean;
};

export type BlockPolicyMap = Record<string, BlockPolicy>;

/**
 * The section a node lives in. The live tree is authoritative: the nearest
 * `SectionNode` ancestor wins, so a moved block changes membership with its
 * parent. A flat document (or a stray root-level block) returns `null`.
 */
export function sectionForNode(
  node: LexicalNode | null | undefined,
): string | null {
  let current: LexicalNode | null = node ?? null;
  while (current !== null) {
    if ($isSectionNode(current)) {
      return current.getSectionKey();
    }
    current = current.getParent();
  }
  return null;
}

/**
 * The addressable block that owns a node: the highest element below a
 * `SectionNode` or the root. Returns `null` for the root itself and for a
 * section wrapper, which is structure rather than a block.
 */
export function $blockForNode(node: LexicalNode | null | undefined): LexicalNode | null {
  let current: LexicalNode | null = node ?? null;
  while (current !== null) {
    const parent = current.getParent();
    if (parent === null) {
      return null;
    }
    if ($isSectionNode(current)) {
      return null;
    }
    if ($isSectionNode(parent) || parent === $getRoot()) {
      return current;
    }
    current = parent;
  }
  return null;
}

/**
 * Whether the caller may edit a section. `null` means the block is not inside
 * a section (a flat schema-1 document), so the host's base `readOnly` flag is
 * the only gate and the editor allows the mutation. A section key with no
 * policy entry fails closed: the projection never advertises a section the
 * client may not safely reason about.
 */
export function canEditSection(
  sections: SectionPolicyMap,
  sectionKey: string | null | undefined,
): boolean {
  if (sectionKey === null || sectionKey === undefined) {
    return true;
  }
  return sections[sectionKey]?.capabilities.write === true;
}

/** Whether a block id appears in the set of live-locked blocks. */
export function isBlockLocked(
  lockedBlockIds: ReadonlySet<string> | readonly string[] | null | undefined,
  blockId: string | null | undefined,
): boolean {
  if (blockId === null || blockId === undefined || lockedBlockIds == null) {
    return false;
  }
  if (lockedBlockIds instanceof Set) {
    return lockedBlockIds.has(blockId);
  }
  if (
    typeof (lockedBlockIds as ReadonlySet<string>).has === 'function'
  ) {
    return (lockedBlockIds as ReadonlySet<string>).has(blockId);
  }
  return (lockedBlockIds as readonly string[]).includes(blockId);
}

export type MutationRange = {
  sections: SectionPolicyMap;
  /**
   * Every section key touched by the operation. `null` is a flat/root-level
   * block, which falls back to the base behaviour. A move passes both the
   * source and target section so either being read-only refuses the move.
   */
  touched: Array<string | null>;
  /**
   * The ids of *touched* locked blocks. Callers pass only blocks inside the
   * affected range; a locked block elsewhere in the document must not freeze
   * editing.
   */
  lockedBlockIds?: readonly string[];
};

/**
 * The shared half of every guard: an operation may proceed only when every
 * touched section is writable and no touched block is locked. Selection-based
 * commands and explicit gutter moves both use this, so the two paths cannot
 * drift.
 */
export function canMutateRange({
  sections,
  touched,
  lockedBlockIds,
}: MutationRange): boolean {
  if (lockedBlockIds !== undefined && lockedBlockIds.length > 0) {
    return false;
  }
  return touched.every((sectionKey) => canEditSection(sections, sectionKey));
}
