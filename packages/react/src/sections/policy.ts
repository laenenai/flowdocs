import {INSERT_CHECK_LIST_COMMAND, INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, REMOVE_LIST_COMMAND} from '@lexical/list';
import {TOGGLE_LINK_COMMAND} from '@lexical/link';
import {INSERT_TABLE_COMMAND} from '@lexical/table';
import {$getBlockId} from '@lexical/extension';
import {
  $getRoot,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  CUT_COMMAND,
  FORMAT_ELEMENT_COMMAND,
  FORMAT_TEXT_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  PASTE_COMMAND,
  type AnyLexicalCommand,
  type LexicalNode,
  type RangeSelection,
} from 'lexical';

import {INSERT_ANCHOR_COMMAND} from '../anchors/HostAnchorPlugin';
import {INSERT_IMAGE_COMMAND} from '../assets/ImageUploadPlugin';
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
 * A pristine empty paragraph carries no content: no children and no text.
 * Lexical recreates one when it is handed an empty root, which happens once
 * per editor mount before the collaborative state arrives. That bootstrap
 * paragraph is not user content.
 */
export function $isPristineEmptyParagraph(node: LexicalNode): boolean {
  return (
    $isParagraphNode(node) &&
    node.getTextContent() === '' &&
    // Yjs materialises an empty paragraph with a line-break child.
    node.getChildren().every($isLineBreakNode)
  );
}

/**
 * A sectioned document never keeps content outside a section. A stray block
 * with content moves into the preceding section (or the first section, in
 * document order). A pristine empty paragraph at the root is dropped instead:
 * it is the editor's empty-root bootstrap artifact, and promoting it into a
 * section would add an untracked block to a document the user only opened --
 * enough to change the manifest digest and reopen an accepted document.
 * Flat documents have no sections and are left untouched.
 */
export function $normalizeStrayRootBlocks(): void {
  const root = $getRoot();
  const children = root.getChildren();
  const sections = children.filter((child) => $isSectionNode(child));
  if (sections.length === 0) {
    return;
  }

  const firstSection = sections[0]!;
  let beforeFirstCount = 0;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]!;
    if ($isSectionNode(child)) {
      continue;
    }
    if ($isPristineEmptyParagraph(child)) {
      child.remove();
      continue;
    }
    const preceding = children
      .slice(0, index)
      .reverse()
      .find((candidate) => $isSectionNode(candidate));
    if (preceding !== undefined) {
      preceding.append(child);
    } else {
      // A block before the first section still belongs to it; insert in
      // document order so several strays do not reverse.
      firstSection.splice(beforeFirstCount, 0, [child]);
      beforeFirstCount += 1;
    }
  }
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

/** The two keystrokes whose target depends on the caret edge. */
export type BoundaryCommand = 'backspace' | 'delete';
export type BoundaryDirection = 'previous' | 'next' | null;

/**
 * Which adjacent block a Backspace/Delete would reach. Only a collapsed caret
 * at the true edge of its block touches a neighbour: Backspace looks at the
 * previous block only at the block start, Delete at the next block only at the
 * block end. A non-collapsed selection deletes what it spans, so it never
 * pulls in an outside block.
 */
export function neighbourDirection({
  command,
  collapsed,
  atStart,
  atEnd,
}: {
  command: BoundaryCommand;
  collapsed: boolean;
  atStart: boolean;
  atEnd: boolean;
}): BoundaryDirection {
  if (!collapsed) {
    return null;
  }
  if (command === 'backspace') {
    return atStart ? 'previous' : null;
  }
  return atEnd ? 'next' : null;
}

/**
 * The canonical list of commands that can change document content. Guarding
 * this one list keeps the plugin and any disabled-state logic in sync with the
 * toolbar. Selection, history, and view commands are deliberately absent.
 */
/** The state a block's status affordance should show. */
export type BlockStatus = 'none' | 'instructions' | 'notes' | 'both';

/** True when the block carries non-empty author instructions. */
function hasInstructions(block: BlockPolicy | undefined): boolean {
  return block?.instructions !== null &&
    block?.instructions !== undefined &&
    block.instructions.trim() !== '';
}

/**
 * One chip replaces the separate instruction and note controls: instructions,
 * open notes, both, or nothing. A block outside the template still shows its
 * notes, so comments are never hidden.
 */
export function blockStatus(
  block: BlockPolicy | undefined,
  openNotes: number,
): BlockStatus {
  const instructions = hasInstructions(block);
  const notes = openNotes > 0;
  if (instructions && notes) {
    return 'both';
  }
  if (instructions) {
    return 'instructions';
  }
  return notes ? 'notes' : 'none';
}

/** The accessible name for the status chip. */
export function blockStatusLabel(input: {
  label: string;
  status: BlockStatus;
  openNotes: number;
}): string {
  const parts: string[] = [];
  if (input.status === 'instructions' || input.status === 'both') {
    parts.push('instructions');
  }
  if (input.openNotes > 0) {
    parts.push(
      `${input.openNotes} open ${input.openNotes === 1 ? 'note' : 'notes'}`,
    );
  }
  return parts.length === 0 ? input.label : `${input.label}: ${parts.join(', ')}`;
}

/**
 * A status popover opens downward by default. Flip it above the trigger when
 * the space below cannot hold it, so the last block's move actions stay
 * reachable instead of being clipped by the editor.
 */
export function popoverPlacement(input: {
  viewportHeight: number;
  triggerBottom: number;
  popoverHeight?: number;
}): 'below' | 'above' {
  const needed = (input.popoverHeight ?? 220) + 12;
  return input.viewportHeight - input.triggerBottom < needed ? 'above' : 'below';
}

/**
 * Guidance belongs next to the block a writer is in: show it while the block
 * is focused, or while it is still empty and the instruction is acting as the
 * prompt.
 */
export function showInstructionHint(
  instructions: string | null,
  state: {focused: boolean; empty: boolean},
): boolean {
  return (
    (instructions?.trim() ?? '') !== '' && (state.focused || state.empty)
  );
}

/**
 * A move is structural, so both the source and target sections must be
 * writable and the block must be unlocked. `canMutateRange` stays the single
 * authority for section capabilities; flat documents (no policy entries)
 * resolve to writable.
 */
export function canMoveBetween(input: {
  sections: SectionPolicyMap;
  fromSection: string | null;
  toSection: string | null;
  locked: boolean;
}): boolean {
  if (input.locked) {
    return false;
  }
  return canMutateRange({
    sections: input.sections,
    touched: [input.fromSection, input.toSection],
  });
}

export const GUARDED_CONTENT_COMMANDS: readonly AnyLexicalCommand[] = [
  CONTROLLED_TEXT_INSERTION_COMMAND,
  FORMAT_TEXT_COMMAND,
  FORMAT_ELEMENT_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  CUT_COMMAND,
  PASTE_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_CHECK_LIST_COMMAND,
  REMOVE_LIST_COMMAND,
  INSERT_TABLE_COMMAND,
  TOGGLE_LINK_COMMAND,
  INSERT_IMAGE_COMMAND,
  INSERT_ANCHOR_COMMAND,
];

/** The directional boundary semantics for a guarded command, if any. */
export function boundaryCommandFor(
  command: AnyLexicalCommand,
): BoundaryCommand | null {
  if (command === KEY_BACKSPACE_COMMAND) {
    return 'backspace';
  }
  if (command === KEY_DELETE_COMMAND) {
    return 'delete';
  }
  return null;
}

function $isCaretAtBlockEdge(
  block: LexicalNode,
  selection: RangeSelection,
  edge: 'start' | 'end',
): boolean {
  const point = edge === 'start' ? selection.anchor : selection.focus;
  const pointNode = point.getNode();

  if ($isElementNode(block)) {
    const textNodes = block.getAllTextNodes();
    if (textNodes.length > 0) {
      const target =
        edge === 'start' ? textNodes[0] : textNodes[textNodes.length - 1];
      const targetOffset =
        edge === 'start' ? 0 : target.getTextContentSize();
      return pointNode === target && point.offset === targetOffset;
    }

    const child =
      edge === 'start' ? block.getFirstChild() : block.getLastChild();
    if (child !== null) {
      const childOffset =
        edge === 'start' ? 0 : child.getTextContentSize();
      return pointNode === child && point.offset === childOffset;
    }

    // An empty block holds the caret directly at offset 0 on both edges.
    return pointNode === block && point.offset === 0;
  }

  if ($isTextNode(block)) {
    const offset = edge === 'start' ? 0 : block.getTextContentSize();
    return pointNode === block && point.offset === offset;
  }

  return false;
}

type TouchedSelection = {
  touched: Array<string | null>;
  lockedBlockIds: string[];
};

function $touchedSelection(
  blocks: BlockPolicyMap,
  boundary: BoundaryCommand | null,
): TouchedSelection {
  const touched = new Set<string | null>();
  const blockIds = new Set<string>();
  const lockedIds = new Set(
    Object.values(blocks)
      .filter((blockPolicy) => blockPolicy.locked)
      .map((blockPolicy) => blockPolicy.blockId),
  );

  const collect = (node: LexicalNode): void => {
    touched.add(sectionForNode(node));
    const block = $blockForNode(node);
    if (block !== null) {
      const blockId = $getBlockId(block);
      if (blockId !== null) {
        blockIds.add(blockId);
      }
    }
  };

  const selection = $getSelection();
  if (
    selection !== null &&
    ($isRangeSelection(selection) || $isNodeSelection(selection))
  ) {
    for (const node of selection.getNodes()) {
      collect(node);
    }

    if ($isRangeSelection(selection)) {
      collect(selection.anchor.getNode());
      collect(selection.focus.getNode());

      if (boundary !== null && selection.isCollapsed()) {
        const block = $blockForNode(selection.anchor.getNode());
        if (block !== null) {
          const direction = neighbourDirection({
            atEnd: $isCaretAtBlockEdge(block, selection, 'end'),
            atStart: $isCaretAtBlockEdge(block, selection, 'start'),
            collapsed: true,
            command: boundary,
          });
          const neighbour =
            direction === 'previous'
              ? block.getPreviousSibling()
              : direction === 'next'
                ? block.getNextSibling()
                : null;
          if (neighbour !== null) {
            collect(neighbour);
          }
        }
      }
    }
  }

  return {
    lockedBlockIds: [...blockIds].filter((blockId) =>
      isBlockLocked(lockedIds, blockId),
    ),
    touched: [...touched],
  };
}

/**
 * The shared selection guard used by both the plugin and toolbar preflights.
 * `boundary` adds at most the one adjacent block a Backspace/Delete can reach.
 */
export function $canMutateSelection(
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
  boundary: BoundaryCommand | null = null,
): boolean {
  const {touched, lockedBlockIds} = $touchedSelection(blocks, boundary);
  return canMutateRange({lockedBlockIds, sections, touched});
}
