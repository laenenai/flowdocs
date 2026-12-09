import {BlockIdExtension, buildEditorFromExtensions, defineExtension} from '@lexical/extension';
import {$getBlockId} from '@lexical/extension';
import {INSERT_CHECK_LIST_COMMAND, INSERT_ORDERED_LIST_COMMAND, INSERT_UNORDERED_LIST_COMMAND, REMOVE_LIST_COMMAND} from '@lexical/list';
import {TOGGLE_LINK_COMMAND} from '@lexical/link';
import {INSERT_TABLE_COMMAND} from '@lexical/table';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $setSelection,
  configExtension,
  FORMAT_ELEMENT_COMMAND,
  FORMAT_TEXT_COMMAND,
  SELECTION_CHANGE_COMMAND,
  type ElementNode,
  type LexicalEditor,
} from 'lexical';
import {beforeEach, describe, expect, it} from 'vitest';

import {INSERT_ANCHOR_COMMAND} from '../anchors/HostAnchorPlugin';
import {INSERT_IMAGE_COMMAND} from '../assets/ImageUploadPlugin';
import {
  $createSectionNode,
  $isIdentifiedBlock,
  $isSectionNode,
  SectionNode,
} from './SectionNode';
import {
  $canMutateSelection,
  $normalizeStrayRootBlocks,
  blockStatus,
  popoverPlacement,
  showInstructionHint,
  blockStatusLabel,
  canMoveBetween,
  GUARDED_CONTENT_COMMANDS,
  boundaryCommandFor,
  canEditSection,
  canMutateRange,
  isBlockLocked,
  neighbourDirection,
  sectionForNode,
  type BlockPolicy,
  type SectionPolicy,
} from './policy';

function policy(
  capabilities: Partial<SectionPolicy['capabilities']> = {},
  overrides: Partial<SectionPolicy> = {},
): SectionPolicy {
  return {
    capabilities: {
      read: true,
      comment: true,
      write: true,
      review: false,
      ...capabilities,
    },
    canUnlock: false,
    instructions: null,
    key: 'finance',
    label: 'Finance',
    requiredMet: 2,
    requiredTotal: 3,
    ...overrides,
  };
}

let editor: LexicalEditor;

beforeEach(() => {
  editor = buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        configExtension(BlockIdExtension, {
          $isIdentifiedBlock,
        }),
      ],
      name: 'flowdoc-policy-test',
      nodes: () => [SectionNode],
    }),
  );
});

describe('canMutateRange', () => {
  it('refuses a write when the selection touches a read-only section', () => {
    expect(
      canMutateRange({
        sections: {finance: policy({write: false})},
        touched: ['finance'],
      }),
    ).toBe(false);
    expect(
      canMutateRange({
        sections: {finance: policy({write: true})},
        touched: ['finance'],
      }),
    ).toBe(true);
  });

  it('refuses a write when any touched block is locked', () => {
    expect(
      canMutateRange({
        sections: {finance: policy({write: true})},
        touched: ['finance'],
        lockedBlockIds: ['b1'],
      }),
    ).toBe(false);
  });

  it('falls back to base behaviour for a flat document', () => {
    expect(canEditSection({}, null)).toBe(true);
    expect(canMutateRange({sections: {}, touched: [null]})).toBe(true);
    expect(canMutateRange({sections: {}, touched: []})).toBe(true);
  });

  it('treats a block whose section has no policy entry as not editable', () => {
    expect(canEditSection({}, 'unknown')).toBe(false);
    expect(
      canMutateRange({sections: {}, touched: ['unknown']}),
    ).toBe(false);
  });

  it('blocks a move when the source or target section is read-only', () => {
    const sections = {
      finance: policy({write: true}, {key: 'finance', label: 'Finance'}),
      legal: policy({write: false}, {key: 'legal', label: 'Legal'}),
    };
    expect(
      canMutateRange({sections, touched: ['finance', 'legal']}),
    ).toBe(false);
    expect(
      canMutateRange({sections, touched: ['legal', 'finance']}),
    ).toBe(false);
    expect(
      canMutateRange({sections, touched: ['finance', 'finance']}),
    ).toBe(true);
  });

  it('blocks a move when the moved block is locked', () => {
    const sections = {
      finance: policy({write: true}, {key: 'finance'}),
      legal: policy({write: true}, {key: 'legal'}),
    };
    expect(
      canMutateRange({
        lockedBlockIds: ['b1'],
        sections,
        touched: ['finance', 'legal'],
      }),
    ).toBe(false);
  });
});

describe('isBlockLocked', () => {
  it('matches a block id against the locked set', () => {
    expect(isBlockLocked(['b1'], 'b1')).toBe(true);
    expect(isBlockLocked(['b1'], 'b2')).toBe(false);
    expect(isBlockLocked(new Set(['b1']), 'b1')).toBe(true);
  });

  it('treats a block with no lock entry as unlocked', () => {
    expect(isBlockLocked([], null)).toBe(false);
    expect(isBlockLocked([], undefined)).toBe(false);
    expect(isBlockLocked([], 'untracked')).toBe(false);
  });
});

describe('$normalizeStrayRootBlocks', () => {
  function seed(
    rootNodes: Array<'section' | 'empty' | 'content'>,
  ): void {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        for (const kind of rootNodes) {
          if (kind === 'section') {
            const section = $createSectionNode({
              label: 'Finance',
              sectionKey: 'finance',
            });
            section.append(
              $createParagraphNode().append($createTextNode('Budget')),
            );
            root.append(section);
          } else if (kind === 'empty') {
            root.append($createParagraphNode());
          } else {
            root.append(
              $createParagraphNode().append($createTextNode('Stray content')),
            );
          }
        }
      },
      {discrete: true},
    );
  }

  const shape = (): Array<{type: string; text: string}> =>
    editor.getEditorState().read(() => {
      const out: Array<{type: string; text: string}> = [];
      for (const child of $getRoot().getChildren()) {
        out.push({
          type: $isSectionNode(child) ? 'section' : child.getType(),
          text: child.getTextContent(),
        });
      }
      return out;
    });

  it('drops the empty-root bootstrap paragraph instead of promoting it', () => {
    // The editor mounts with an empty-root paragraph before the collaborative
    // state arrives; promoting it would change the document digest on open.
    seed(['empty', 'section']);
    editor.update(() => $normalizeStrayRootBlocks(), {discrete: true});

    const nodes = shape();
    expect(nodes.map((node) => node.type)).toEqual(['section']);
    expect(nodes[0]?.text).toBe('Budget');
  });

  it('moves a stray block with content into the preceding section', () => {
    seed(['section', 'content']);
    editor.update(() => $normalizeStrayRootBlocks(), {discrete: true});

    const nodes = shape();
    expect(nodes.map((node) => node.type)).toEqual(['section']);
    expect(nodes[0]?.text.replace(/\s+/g, ' ').trim()).toBe(
      'Budget Stray content',
    );
  });

  it('inserts a stray before the first section at its start', () => {
    seed(['content', 'section']);
    editor.update(() => $normalizeStrayRootBlocks(), {discrete: true});

    const nodes = shape();
    expect(nodes.map((node) => node.type)).toEqual(['section']);
    expect(nodes[0]?.text.replace(/\s+/g, ' ').trim()).toBe(
      'Stray content Budget',
    );
  });

  it('leaves a flat document untouched', () => {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append($createParagraphNode());
        root.append(
          $createParagraphNode().append($createTextNode('Flat content')),
        );
      },
      {discrete: true},
    );
    editor.update(() => $normalizeStrayRootBlocks(), {discrete: true});

    expect(shape()).toEqual([
      {type: 'paragraph', text: ''},
      {type: 'paragraph', text: 'Flat content'},
    ]);
  });
});

describe('sectionForNode', () => {
  function seedSection(): void {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const section = $createSectionNode({
          label: 'Finance',
          sectionKey: 'finance',
        });
        section.append(
          $createParagraphNode().append($createTextNode('Budget')),
        );
        root.append(section);
        root.append(
          $createParagraphNode().append($createTextNode('Root stray')),
        );
      },
      {discrete: true},
    );
  }

  it('resolves the nearest SectionNode ancestor', () => {
    seedSection();

    editor.read(() => {
      const root = $getRoot();
      const section = root.getFirstChildOrThrow() as ElementNode;
      const paragraph = section.getFirstChildOrThrow() as ElementNode;
      const text = paragraph.getFirstChildOrThrow();

      expect(sectionForNode(text)).toBe('finance');
      expect(sectionForNode(paragraph)).toBe('finance');
      expect(sectionForNode(section)).toBe('finance');
      expect(sectionForNode(root.getLastChildOrThrow())).toBeNull();
      expect(sectionForNode(null)).toBeNull();
      expect(sectionForNode(undefined)).toBeNull();
    });
  });
});

function blockPolicy(blockId: string, locked: boolean): BlockPolicy {
  return {blockId, instructions: null, label: blockId, locked};
}

describe('GUARDED_CONTENT_COMMANDS', () => {
  it('includes every command the toolbar can use to mutate content', () => {
    const mutating = [
      INSERT_UNORDERED_LIST_COMMAND,
      INSERT_ORDERED_LIST_COMMAND,
      INSERT_CHECK_LIST_COMMAND,
      REMOVE_LIST_COMMAND,
      INSERT_TABLE_COMMAND,
      TOGGLE_LINK_COMMAND,
      INSERT_IMAGE_COMMAND,
      INSERT_ANCHOR_COMMAND,
      FORMAT_TEXT_COMMAND,
      FORMAT_ELEMENT_COMMAND,
    ];

    for (const command of mutating) {
      expect(GUARDED_CONTENT_COMMANDS).toContain(command);
    }
  });

  it('does not guard selection/view commands', () => {
    expect(GUARDED_CONTENT_COMMANDS).not.toContain(SELECTION_CHANGE_COMMAND);
  });

  it('maps Backspace/Delete to their directional boundary semantics', () => {
    const backspace = GUARDED_CONTENT_COMMANDS.find(
      (command) => boundaryCommandFor(command) === 'backspace',
    );
    const del = GUARDED_CONTENT_COMMANDS.find(
      (command) => boundaryCommandFor(command) === 'delete',
    );
    expect(backspace).toBeDefined();
    expect(del).toBeDefined();
    expect(boundaryCommandFor(INSERT_TABLE_COMMAND)).toBeNull();
  });
});

describe('neighbourDirection', () => {
  it('reaches the previous block only for Backspace at the block start', () => {
    expect(
      neighbourDirection({
        atEnd: false,
        atStart: true,
        collapsed: true,
        command: 'backspace',
      }),
    ).toBe('previous');
    expect(
      neighbourDirection({
        atEnd: false,
        atStart: false,
        collapsed: true,
        command: 'backspace',
      }),
    ).toBeNull();
  });

  it('reaches the next block only for Delete at the block end', () => {
    expect(
      neighbourDirection({
        atEnd: true,
        atStart: false,
        collapsed: true,
        command: 'delete',
      }),
    ).toBe('next');
    expect(
      neighbourDirection({
        atEnd: false,
        atStart: false,
        collapsed: true,
        command: 'delete',
      }),
    ).toBeNull();
  });

  it('never reaches outside a non-collapsed selection', () => {
    expect(
      neighbourDirection({
        atEnd: true,
        atStart: true,
        collapsed: false,
        command: 'backspace',
      }),
    ).toBeNull();
    expect(
      neighbourDirection({
        atEnd: true,
        atStart: true,
        collapsed: false,
        command: 'delete',
      }),
    ).toBeNull();
  });
});

describe('$canMutateSelection', () => {
  function seedThreeBlocks(): void {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        const section = $createSectionNode({
          label: 'Finance',
          sectionKey: 'finance',
        });
        section.append(
          $createParagraphNode().append($createTextNode('Locked before')),
          $createParagraphNode().append($createTextNode('Editable middle')),
          $createParagraphNode().append($createTextNode('Locked after')),
        );
        root.append(section);
      },
      {discrete: true},
    );
  }

  it('only consults the neighbour in the direction the key actually reaches', () => {
    seedThreeBlocks();
    const sections = {finance: policy({write: true})};

    editor.update(
      () => {
        const section = $getRoot().getFirstChildOrThrow() as ElementNode;
        const previous = section.getChildAtIndex(0) as ElementNode;
        const middle = section.getChildAtIndex(1) as ElementNode;
        const next = section.getChildAtIndex(2) as ElementNode;
        const text = middle.getFirstChildOrThrow();
        const previousId = $getBlockId(previous);
        const middleId = $getBlockId(middle);
        const nextId = $getBlockId(next);
        if (previousId === null || middleId === null || nextId === null) {
          throw new Error('Expected block ids');
        }
        const blocks = {
          [middleId]: blockPolicy(middleId, false),
          [nextId]: blockPolicy(nextId, true),
          [previousId]: blockPolicy(previousId, true),
        };

        const caretAt = (offset: number) => {
          const selection = $createRangeSelection();
          selection.anchor.set(text.getKey(), offset, 'text');
          selection.focus.set(text.getKey(), offset, 'text');
          $setSelection(selection);
        };

        // Mid-block Backspace/Delete do not reach a locked neighbour.
        caretAt(3);
        expect($canMutateSelection(sections, blocks, 'backspace')).toBe(true);
        expect($canMutateSelection(sections, blocks, 'delete')).toBe(true);

        // At the start, Backspace reaches the locked previous block; Delete
        // does not reach forward until the caret is at the block end.
        caretAt(0);
        expect($canMutateSelection(sections, blocks, 'backspace')).toBe(false);
        expect($canMutateSelection(sections, blocks, 'delete')).toBe(true);

        // At the end, Delete reaches the locked next block.
        caretAt(text.getTextContentSize());
        expect($canMutateSelection(sections, blocks, 'backspace')).toBe(true);
        expect($canMutateSelection(sections, blocks, 'delete')).toBe(false);
      },
    );
  });

  it('enforces block locks in a flat document with no section policy', () => {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append(
          $createParagraphNode().append($createTextNode('Locked block')),
          $createParagraphNode().append($createTextNode('Open block')),
        );
      },
      {discrete: true},
    );

    editor.update(() => {
      const root = $getRoot();
      const locked = root.getChildAtIndex(0) as ElementNode;
      const open = root.getChildAtIndex(1) as ElementNode;
      const lockedId = $getBlockId(locked);
      const openId = $getBlockId(open);
      if (lockedId === null || openId === null) {
        throw new Error('Expected block ids');
      }
      const blocks = {
        [lockedId]: blockPolicy(lockedId, true),
        [openId]: blockPolicy(openId, false),
      };

      const selectBlock = (block: ElementNode) => {
        const text = block.getFirstChildOrThrow();
        const selection = $createRangeSelection();
        selection.anchor.set(text.getKey(), 0, 'text');
        selection.focus.set(text.getKey(), text.getTextContentSize(), 'text');
        $setSelection(selection);
      };

      // A flat document has no section entry, so only the block lock stands
      // between the caret and a mutation.
      selectBlock(locked);
      expect($canMutateSelection({}, blocks, 'backspace')).toBe(false);

      selectBlock(open);
      expect($canMutateSelection({}, blocks, 'backspace')).toBe(true);
    });
  });
});

describe('block status and moves', () => {
  const block = {
    blockId: 'b1',
    label: 'Budget',
    instructions: 'One row per cost centre.',
    locked: false,
  };

  it('derives the chip state from instructions and open notes', () => {
    expect(blockStatus(block, 0)).toBe('instructions');
    expect(blockStatus({...block, instructions: null}, 2)).toBe('notes');
    expect(blockStatus(block, 2)).toBe('both');
    expect(blockStatus({...block, instructions: null}, 0)).toBe('none');
    expect(blockStatus(undefined, 2)).toBe('notes');
  });

  it('names the chip for assistive technology', () => {
    expect(
      blockStatusLabel({label: 'Budget', status: 'both', openNotes: 2}),
    ).toBe('Budget: instructions, 2 open notes');
    expect(
      blockStatusLabel({label: 'Budget', status: 'notes', openNotes: 1}),
    ).toBe('Budget: 1 open note');
    expect(blockStatusLabel({label: 'Budget', status: 'instructions', openNotes: 0})).toBe(
      'Budget: instructions',
    );
    expect(blockStatusLabel({label: 'Budget', status: 'none', openNotes: 0})).toBe(
      'Budget',
    );
  });

  it('refuses a move into a section the caller cannot write or from a locked block', () => {
    const sections = {
      finance: policy({write: true}),
      legal: policy({write: false}),
    };
    expect(
      canMoveBetween({
        sections,
        fromSection: 'finance',
        toSection: 'legal',
        locked: false,
      }),
    ).toBe(false);
    expect(
      canMoveBetween({
        sections,
        fromSection: 'finance',
        toSection: 'finance',
        locked: true,
      }),
    ).toBe(false);
    expect(
      canMoveBetween({
        sections,
        fromSection: 'finance',
        toSection: 'finance',
        locked: false,
      }),
    ).toBe(true);
    expect(
      canMoveBetween({sections: {}, fromSection: null, toSection: null, locked: false}),
    ).toBe(true);
  });
});

describe('showInstructionHint', () => {
  it('shows the hint only for a focused or empty block with instructions', () => {
    expect(showInstructionHint('Rows', {focused: true, empty: false})).toBe(true);
    expect(showInstructionHint('Rows', {focused: false, empty: true})).toBe(true);
    expect(showInstructionHint('Rows', {focused: false, empty: false})).toBe(false);
    expect(showInstructionHint(null, {focused: true, empty: true})).toBe(false);
    expect(showInstructionHint('   ', {focused: true, empty: true})).toBe(false);
  });
});

describe('popoverPlacement', () => {
  it('opens above when the trigger is close to the bottom of the viewport', () => {
    expect(
      popoverPlacement({popoverHeight: 200, triggerBottom: 900, viewportHeight: 1000}),
    ).toBe('above');
    expect(
      popoverPlacement({popoverHeight: 200, triggerBottom: 300, viewportHeight: 1000}),
    ).toBe('below');
  });
});
