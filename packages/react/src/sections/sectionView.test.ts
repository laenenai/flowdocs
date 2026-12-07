import {
  BlockIdExtension,
  buildEditorFromExtensions,
  configExtension,
  defineExtension,
} from '@lexical/extension';
import {
  $createParagraphNode,
  $createRangeSelection,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $setSelection,
} from 'lexical';
import {beforeEach, describe, expect, it} from 'vitest';

import {
  $createSectionNode,
  $isIdentifiedBlock,
  SectionNode,
  type SectionNodePayload,
} from './SectionNode';
import type {SectionPolicy} from './policy';
import {
  $buildOutlineEntries,
  $countSectionBlocks,
  $moveSelectionOutOfFoldedSection,
  $selectSectionStart,
} from './sectionView';

function section(
  input: SectionNodePayload,
  blocks: string[],
): ReturnType<typeof $createSectionNode> {
  const node = $createSectionNode(input);
  for (const text of blocks) {
    const paragraph = $createParagraphNode();
    paragraph.append($createTextNode(text));
    node.append(paragraph);
  }
  return node;
}

function policy(overrides: Partial<SectionPolicy> = {}): SectionPolicy {
  return {
    capabilities: {
      comment: true,
      read: true,
      review: false,
      write: true,
    },
    canUnlock: false,
    instructions: null,
    key: 'finance',
    label: 'Finance',
    requiredMet: 1,
    requiredTotal: 2,
    ...overrides,
  };
}

function selectionText(): string | null {
  const selection = $getSelection();
  return $isRangeSelection(selection)
    ? selection.anchor.getNode().getTextContent()
    : null;
}

describe('outline entries', () => {
  const editor = buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        configExtension(BlockIdExtension, {$isIdentifiedBlock}),
      ],
      name: 'flowdoc-outline-test',
      nodes: () => [SectionNode],
    }),
  );

  beforeEach(() => {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append(
          section({label: 'Finance', sectionKey: 'finance'}, [
            'Budget',
            'Assumptions',
          ]),
          section({label: 'Legal', sectionKey: 'legal'}, ['Clauses']),
        );
      },
      {discrete: true},
    );
  });

  it('lists sections in document order with direct block counts', () => {
    const entries = editor.getEditorState().read(() =>
      $buildOutlineEntries({
        finance: policy({label: 'Finance (server)'}),
      }),
    );

    expect(entries).toEqual([
      {
        blockCount: 2,
        label: 'Finance (server)',
        requiredMet: 1,
        requiredTotal: 2,
        sectionKey: 'finance',
      },
      {
        blockCount: 1,
        label: 'Legal',
        sectionKey: 'legal',
      },
    ]);
  });

  it('falls back to the section label without a policy entry', () => {
    const entries = editor.getEditorState().read(() =>
      $buildOutlineEntries({}),
    );
    expect(entries.map((entry) => entry.label)).toEqual(['Finance', 'Legal']);
    expect(entries.every((entry) => entry.requiredTotal === undefined)).toBe(
      true,
    );
  });

  it('counts only direct identified block children', () => {
    const count = editor.getEditorState().read(() => {
      const first = $getRoot().getFirstChild();
      return first === null ? 0 : $countSectionBlocks(first as SectionNode);
    });
    expect(count).toBe(2);
  });
});

describe('fold selection handling', () => {
  const editor = buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        configExtension(BlockIdExtension, {$isIdentifiedBlock}),
      ],
      name: 'flowdoc-fold-selection-test',
      nodes: () => [SectionNode],
    }),
  );

  function setCaretToFirstBlock(sectionKey: string): void {
    editor.update(
      () => {
        const root = $getRoot();
        const sectionNode = root
          .getChildren()
          .find(
            (child): child is SectionNode =>
              child instanceof SectionNode &&
              child.getSectionKey() === sectionKey,
          );
        const text = sectionNode?.getFirstDescendant();
        if (text === null || text === undefined) {
          throw new Error(`No text block in ${sectionKey}`);
        }
        const selection = $createRangeSelection();
        selection.anchor.set(text.getKey(), 0, 'text');
        selection.focus.set(text.getKey(), 0, 'text');
        $setSelection(selection);
      },
      {discrete: true},
    );
  }

  function seedThreeSections(): void {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append(
          section({label: 'Finance', sectionKey: 'finance'}, [
            'Finance first',
            'Finance last',
          ]),
          section({label: 'Legal', sectionKey: 'legal'}, ['Legal body']),
          section({label: 'Ops', sectionKey: 'ops'}, ['Ops body']),
        );
      },
      {discrete: true},
    );
  }

  function moveOutOfFolded(folded: ReadonlySet<string>): boolean {
    let moved = false;
    editor.update(
      () => {
        moved = $moveSelectionOutOfFoldedSection(folded);
      },
      {discrete: true},
    );
    return moved;
  }

  it('moves the caret to the next visible section first block', () => {
    seedThreeSections();
    setCaretToFirstBlock('finance');

    expect(moveOutOfFolded(new Set(['finance']))).toBe(true);
    expect(
      editor.getEditorState().read(selectionText),
    ).toBe('Legal body');
  });

  it('skips other folded sections when looking forward', () => {
    seedThreeSections();
    setCaretToFirstBlock('finance');

    moveOutOfFolded(new Set(['finance', 'legal']));

    expect(editor.getEditorState().read(selectionText)).toBe('Ops body');
  });

  it('falls back to the previous visible section last block', () => {
    seedThreeSections();
    setCaretToFirstBlock('ops');

    moveOutOfFolded(new Set(['ops']));

    const selection = editor.getEditorState().read(() => {
      const current = $getSelection();
      if (!$isRangeSelection(current)) {
        return null;
      }
      return {
        offset: current.anchor.offset,
        text: current.anchor.getNode().getTextContent(),
      };
    });
    expect(selection).toEqual({offset: 'Legal body'.length, text: 'Legal body'});
  });

  it('skips folded previous sections when falling back', () => {
    seedThreeSections();
    setCaretToFirstBlock('ops');

    moveOutOfFolded(new Set(['ops', 'legal']));

    const selection = editor.getEditorState().read(() => {
      const current = $getSelection();
      if (!$isRangeSelection(current)) {
        return null;
      }
      return {
        offset: current.anchor.offset,
        text: current.anchor.getNode().getTextContent(),
      };
    });
    expect(selection).toEqual({
      offset: 'Finance last'.length,
      text: 'Finance last',
    });
  });

  it('moves to the root boundary when every section is folded', () => {
    seedThreeSections();
    setCaretToFirstBlock('legal');

    moveOutOfFolded(new Set(['finance', 'legal', 'ops']));

    const selection = editor.getEditorState().read(() => {
      const current = $getSelection();
      if (!$isRangeSelection(current)) {
        return null;
      }
      return {
        offset: current.anchor.offset,
        type: current.anchor.type,
      };
    });
    expect(selection).toEqual({offset: 3, type: 'element'});
  });

  it('leaves a visible section selection alone', () => {
    seedThreeSections();
    setCaretToFirstBlock('legal');

    const moved = moveOutOfFolded(new Set(['finance']));

    expect(moved).toBe(false);
    expect(editor.getEditorState().read(selectionText)).toBe('Legal body');
  });

  it('selects the section start for outline navigation', () => {
    seedThreeSections();
    let found = false;
    editor.update(
      () => {
        found = $selectSectionStart('legal');
      },
      {discrete: true},
    );

    expect(found).toBe(true);
    expect(editor.getEditorState().read(selectionText)).toBe('Legal body');
  });
});
