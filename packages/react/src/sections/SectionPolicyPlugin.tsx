import {$getBlockId} from '@lexical/extension';
import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $getRoot,
  COMMAND_PRIORITY_HIGH,
  RootNode,
  type LexicalEditor,
} from 'lexical';
import {useEffect} from 'react';

import {$isSectionNode} from './SectionNode';
import {
  $canMutateSelection,
  $normalizeStrayRootBlocks,
  boundaryCommandFor,
  GUARDED_CONTENT_COMMANDS,
  type BlockPolicyMap,
  type SectionPolicyMap,
} from './policy';

export type SectionPolicyPluginProps = {
  /**
   * Section policy from a sectioned document. Omit (or leave `undefined`) for
   * a flat section-content document: block policies still apply through
   * `blocks`, while the section pass is a no-op.
   */
  sections?: SectionPolicyMap;
  /** Live lock/instruction state of addressable blocks; optional. */
  blocks?: BlockPolicyMap;
};

const NO_BLOCKS: BlockPolicyMap = {};
const NO_SECTIONS: SectionPolicyMap = {};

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
      // Lexical owns the section header's child nodes and drops text inserted
      // imperatively. An attribute survives, and CSS renders its value.
      const text = summaryText(state);
      summary.setAttribute('data-summary', text);
      summary.title = text;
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
  sections = NO_SECTIONS,
  blocks = NO_BLOCKS,
}: SectionPolicyPluginProps): null {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const unregister = GUARDED_CONTENT_COMMANDS.map((command) => {
      const boundary = boundaryCommandFor(command);
      return editor.registerCommand(
        command,
        () => !$canMutateSelection(sections, blocks, boundary),
        COMMAND_PRIORITY_HIGH,
      );
    });

    return () => {
      for (const remove of unregister) {
        remove();
      }
    };
  }, [blocks, editor, sections]);

  // A RootNode transform alone is not enough: the collaborative binding can
  // apply the stored document before this effect registers, and an editor
  // mounted on an empty root carries a bootstrap paragraph by then. Re-check
  // after every update and normalize once on mount so that artifact is
  // removed before it can change the document.
  useEffect(() => {
    let scheduled = false;
    const normalizeIfNeeded = () => {
      if (scheduled) {
        return;
      }
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        const strays = editor.getEditorState().read(() => {
          const children = $getRoot().getChildren();
          return (
            children.some($isSectionNode) &&
            children.some((child) => !$isSectionNode(child))
          );
        });
        if (strays) {
          editor.update(() => $normalizeStrayRootBlocks(), {discrete: true});
        }
      });
    };
    const unregisterTransform = editor.registerNodeTransform(RootNode, () => {
      $normalizeStrayRootBlocks();
    });
    const unregisterListener = editor.registerUpdateListener(normalizeIfNeeded);
    normalizeIfNeeded();
    return () => {
      unregisterTransform();
      unregisterListener();
    };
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
