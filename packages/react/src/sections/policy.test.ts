import {buildEditorFromExtensions, defineExtension} from '@lexical/extension';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  type ElementNode,
  type LexicalEditor,
} from 'lexical';
import {beforeEach, describe, expect, it} from 'vitest';

import {$createSectionNode, SectionNode} from './SectionNode';
import {
  canEditSection,
  canMutateRange,
  isBlockLocked,
  sectionForNode,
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
