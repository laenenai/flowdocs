import {$getBlockId} from '@lexical/extension';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $getRoot,
  $getSelection,
  $isNodeSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_HIGH,
  CONTROLLED_TEXT_INSERTION_COMMAND,
  CUT_COMMAND,
  FORMAT_TEXT_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  PASTE_COMMAND,
  RootNode,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';
import {useEffect} from 'react';

import {$isSectionNode} from './SectionNode';
import {
  $blockForNode,
  canMutateRange,
  isBlockLocked,
  sectionForNode,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from './policy';

export type SectionPolicyPluginProps = {
  sections: SectionPolicyMap;
  /** Live lock/instruction state of addressable blocks; optional. */
  blocks?: BlockPolicyMap;
};

const NO_BLOCKS: BlockPolicyMap = {};

type TouchedRange = {
  touched: Array<string | null>;
  lockedBlockIds: string[];
};

/**
 * Collects the section keys and block ids an operation would touch. The
 * selection's anchor/focus and every node it spans are included. For
 * Backspace/Delete a collapsed caret can also merge with an adjacent block, so
 * the neighbour is included when requested.
 */
function $touchedRange(
  blocks: BlockPolicyMap,
  includeNeighbours: boolean,
): TouchedRange {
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

      if (includeNeighbours && selection.isCollapsed()) {
        const block = $blockForNode(selection.anchor.getNode());
        for (const neighbour of [
          block?.getPreviousSibling() ?? null,
          block?.getNextSibling() ?? null,
        ]) {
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
 * Moves any stray root-level block into the preceding section, or to the start
 * of the first section. A sectioned document therefore never keeps content
 * outside a section. Flat documents have no sections and are left untouched.
 */
function $normalizeStrayRootBlocks(): void {
  const root = $getRoot();
  const children = root.getChildren();
  const sections = children.filter((child) => $isSectionNode(child));
  if (sections.length === 0) {
    return;
  }

  const firstSection = sections[0];
  let beforeFirstCount = 0;
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if ($isSectionNode(child)) {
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

type SectionDomState = {
  elementKey: string;
  sectionKey: string;
  policy: SectionPolicyMap[string] | undefined;
  lockedCount: number;
};

function $readSectionDomState(
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
): SectionDomState[] {
  const states: SectionDomState[] = [];
  for (const child of $getRoot().getChildren()) {
    if (!$isSectionNode(child)) {
      continue;
    }
    const sectionKey = child.getSectionKey();
    let lockedCount = 0;
    for (const block of child.getChildren()) {
      const blockId = $getBlockId(block);
      if (blockId !== null && blocks[blockId]?.locked === true) {
        lockedCount += 1;
      }
    }
    states.push({
      elementKey: child.getKey(),
      lockedCount,
      policy: sections[sectionKey],
      sectionKey,
    });
  }
  return states;
}

function summaryText(state: SectionDomState): string {
  const parts: string[] = [];
  if (state.policy !== undefined) {
    parts.push(
      `${state.policy.requiredMet}/${state.policy.requiredTotal} required`,
    );
  }
  if (state.policy === undefined || !state.policy.capabilities.write) {
    parts.push('Read-only');
  }
  if (state.lockedCount > 0) {
    parts.push(`${state.lockedCount} locked`);
  }
  return parts.join(' · ');
}

function applySectionPolicyToDom(
  editor: LexicalEditor,
  sections: SectionPolicyMap,
  blocks: BlockPolicyMap,
): void {
  const states = editor.getEditorState().read(() =>
    $readSectionDomState(sections, blocks),
  );

  for (const state of states) {
    const element = editor.getElementByKey(state.elementKey);
    if (element === null) {
      continue;
    }
    element.setAttribute(
      'data-readonly',
      String(
        state.policy === undefined || !state.policy.capabilities.write,
      ),
    );
    element.setAttribute(
      'data-locked',
      String(state.lockedCount > 0),
    );
    const summary = element.querySelector<HTMLElement>(
      '[data-section-summary]',
    );
    if (summary !== null) {
      summary.textContent = summaryText(state);
    }
  }
}

/**
 * Enforces the section policy for normal authoring and keeps section chrome in
 * sync. The server is authoritative; this plugin is the UX half so an editor
 * never types into a section they cannot write or a block that is locked, and
 * a stray root block is repaired into the structural tree.
 */
export function SectionPolicyPlugin({
  sections,
  blocks = NO_BLOCKS,
}: SectionPolicyPluginProps): null {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const guard = (includeNeighbours: boolean) => (): boolean => {
      const {touched, lockedBlockIds} = $touchedRange(
        blocks,
        includeNeighbours,
      );
      return !canMutateRange({lockedBlockIds, sections, touched});
    };

    const unregister = [
      editor.registerCommand(
        CONTROLLED_TEXT_INSERTION_COMMAND,
        guard(false),
        COMMAND_PRIORITY_HIGH,
      ),
      editor.registerCommand(
        FORMAT_TEXT_COMMAND,
        guard(false),
        COMMAND_PRIORITY_HIGH,
      ),
      editor.registerCommand(
        KEY_ENTER_COMMAND,
        guard(false),
        COMMAND_PRIORITY_HIGH,
      ),
      editor.registerCommand(
        KEY_BACKSPACE_COMMAND,
        guard(true),
        COMMAND_PRIORITY_HIGH,
      ),
      editor.registerCommand(
        KEY_DELETE_COMMAND,
        guard(true),
        COMMAND_PRIORITY_HIGH,
      ),
      editor.registerCommand(CUT_COMMAND, guard(false), COMMAND_PRIORITY_HIGH),
      editor.registerCommand(
        PASTE_COMMAND,
        guard(false),
        COMMAND_PRIORITY_HIGH,
      ),
    ];

    return () => {
      for (const remove of unregister) {
        remove();
      }
    };
  }, [blocks, editor, sections]);

  useEffect(() => {
    return editor.registerNodeTransform(RootNode, () => {
      $normalizeStrayRootBlocks();
    });
  }, [editor]);

  useEffect(() => {
    let frame: number | null = null;

    const apply = () => {
      applySectionPolicyToDom(editor, sections, blocks);
    };
    const schedule = () => {
      if (typeof requestAnimationFrame !== 'function') {
        apply();
        return;
      }
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
      frame = requestAnimationFrame(() => {
        frame = null;
        apply();
      });
    };

    schedule();
    const unregister = editor.registerUpdateListener(schedule);
    return () => {
      unregister();
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    };
  }, [blocks, editor, sections]);

  return null;
}
