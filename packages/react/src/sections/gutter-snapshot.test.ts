import {
  BlockIdExtension,
  buildEditorFromExtensions,
  configExtension,
  defineExtension,
} from '@lexical/extension';
import {$createParagraphNode, $createTextNode, $getRoot} from 'lexical';
import {describe, expect, it} from 'vitest';

import {
  $createSectionNode,
  $isIdentifiedBlock,
  SectionNode,
} from './SectionNode';
import {$gutterSnapshots} from './gutter';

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
