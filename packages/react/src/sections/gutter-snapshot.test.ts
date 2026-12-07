import {
  BlockIdExtension,
  buildEditorFromExtensions,
  configExtension,
  defineExtension,
} from '@lexical/extension';
import {$getBlockId} from '@lexical/extension';
import {$createParagraphNode, $createTextNode, $getRoot} from 'lexical';
import {describe, expect, it} from 'vitest';

import {
  $createSectionNode,
  $isIdentifiedBlock,
  $isSectionNode,
  SectionNode,
} from './SectionNode';
import type {SectionPolicyMap} from './policy';
import {$gutterSnapshots, $moveBlockBy} from './gutter';

function sectionedEditor() {
  const editor = buildEditorFromExtensions(
    defineExtension({
      dependencies: [
        configExtension(BlockIdExtension, {$isIdentifiedBlock}),
      ],
      name: 'flowdoc-gutter-test',
      nodes: () => [SectionNode],
    }),
  );

  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const finance = $createSectionNode({label: 'Finance', sectionKey: 'finance'});
      finance.append($createParagraphNode().append($createTextNode('Budget')));
      finance.append($createParagraphNode().append($createTextNode('Assumptions')));
      const legal = $createSectionNode({label: 'Legal', sectionKey: 'legal'});
      legal.append($createParagraphNode().append($createTextNode('Jurisdiction')));
      root.append(finance, legal);
    },
    {discrete: true},
  );

  return editor;
}

function policy(write: boolean): SectionPolicyMap[string] {
  return {
    canUnlock: false,
    capabilities: {comment: true, read: true, review: false, write},
    instructions: null,
    key: 'section',
    label: 'Section',
    requiredMet: 0,
    requiredTotal: 0,
  };
}

describe('$gutterSnapshots', () => {
  it('returns block rows only, in document order', () => {
    const editor = sectionedEditor();
    const snapshots = editor
      .getEditorState()
      .read(() => $gutterSnapshots({}, {}));

    expect(snapshots.map((snapshot) => snapshot.kind)).toEqual([
      'block',
      'block',
      'block',
    ]);
    expect(snapshots.map((snapshot) => snapshot.sectionKey)).toEqual([
      'finance',
      'finance',
      'legal',
    ]);
  });

  it('keeps a root-level block in the row list', () => {
    const editor = sectionedEditor();
    editor.update(
      () => {
        $getRoot().append(
          $createParagraphNode().append($createTextNode('Loose')),
        );
      },
      {discrete: true},
    );

    const snapshots = editor
      .getEditorState()
      .read(() => $gutterSnapshots({}, {}));
    expect(snapshots).toHaveLength(4);
    expect(snapshots.at(-1)?.sectionKey).toBeNull();
  });
});

describe('empty sections', () => {
  function emptyLegalEditor() {
    const editor = sectionedEditor();
    editor.update(
      () => {
        const root = $getRoot();
        const legal = root.getLastChild();
        if (legal !== null && $isSectionNode(legal)) {
          legal.clear();
        }
      },
      {discrete: true},
    );
    return editor;
  }

  const sections: SectionPolicyMap = {
    finance: policy(true),
    legal: policy(true),
  };

  it('adds one add-first row for a writable empty section', () => {
    const editor = emptyLegalEditor();
    const snapshots = editor
      .getEditorState()
      .read(() => $gutterSnapshots(sections, {}));
    expect(snapshots.map((snapshot) => snapshot.kind)).toEqual([
      'block',
      'block',
      'empty',
    ]);
    const empty = snapshots.at(-1);
    expect(empty?.kind === 'empty' ? empty.sectionKey : null).toBe('legal');
  });

  it('skips an empty section the caller cannot write', () => {
    const editor = emptyLegalEditor();
    const readOnly: SectionPolicyMap = {
      finance: policy(true),
      legal: policy(false),
    };
    const snapshots = editor
      .getEditorState()
      .read(() => $gutterSnapshots(readOnly, {}));
    expect(snapshots.map((snapshot) => snapshot.kind)).toEqual([
      'block',
      'block',
    ]);
  });
});

describe('$moveBlockBy', () => {
  it('swaps a block with its next sibling', () => {
    const editor = sectionedEditor();
    const firstKey = editor.getEditorState().read(() => {
      const finance = $getRoot().getFirstChild();
      return finance !== null && $isSectionNode(finance)
        ? (finance.getFirstChild()?.getKey() ?? null)
        : null;
    });
    expect(firstKey).not.toBeNull();

    editor.update(
      () => {
        expect(
          $moveBlockBy(firstKey!, 1, {finance: policy(true), legal: policy(true)}, {}),
        ).toBe(true);
      },
      {discrete: true},
    );

    const order = editor.getEditorState().read(() => {
      const finance = $getRoot().getFirstChild();
      return finance !== null && $isSectionNode(finance)
        ? finance.getChildren().map((child) => child.getTextContent())
        : [];
    });
    expect(order).toEqual(['Assumptions', 'Budget']);
  });

  it('refuses to move a locked block', () => {
    const editor = sectionedEditor();
    const first = editor.getEditorState().read(() => {
      const finance = $getRoot().getFirstChild();
      const node =
        finance !== null && $isSectionNode(finance)
          ? finance.getFirstChild()
          : null;
      return node === null
        ? null
        : {key: node.getKey(), blockId: $getBlockId(node)};
    });
    expect(first).not.toBeNull();
    let moved = true;
    const lockedId = first!.blockId;
    editor.update(
      () => {
        moved = $moveBlockBy(
          first!.key,
          1,
          {finance: policy(true), legal: policy(true)},
          lockedId === null
            ? {}
            : {
                [lockedId]: {
                  blockId: lockedId,
                  instructions: null,
                  label: 'Budget',
                  locked: true,
                },
              },
        );
      },
      {discrete: true},
    );
    expect(moved).toBe(false);
  });
});
