import {
  $createHorizontalRuleNode,
  $getBlockId,
  BlockIdExtension,
  buildEditorFromExtensions,
  configExtension,
  HorizontalRuleExtension,
} from '@lexical/extension';
import {
  $createListItemNode,
  $createListNode,
  ListExtension,
} from '@lexical/list';
import {RichTextExtension} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  TableExtension,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isDecoratorNode,
  $isElementNode,
  defineExtension,
  type LexicalEditor,
  type LexicalNode,
} from 'lexical';
import {beforeEach, expect, it} from 'vitest';

import {
  $createSectionNode,
  $isIdentifiedBlock,
  $isSectionNode,
  SectionNodeExtension,
} from './SectionNode';

let editor: LexicalEditor;

beforeEach(() => {
  editor = buildEditorFromExtensions(
    defineExtension({
      name: 'flowdoc/client-block-id-test',
      dependencies: [
        RichTextExtension,
        ListExtension,
        TableExtension,
        HorizontalRuleExtension,
        configExtension(BlockIdExtension, {
          $isIdentifiedBlock,
        }),
        SectionNodeExtension,
      ],
    }),
  );
});

it('gives every non-section block a block id, including table rows and cells', () => {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const section = $createSectionNode({sectionKey: 's', label: 'S'});
      section.append(
        $createParagraphNode().append($createTextNode('body')),
        $createListNode('bullet').append(
          $createListItemNode().append(
            $createTextNode('parent'),
            $createListNode('number').append(
              $createListItemNode().append($createTextNode('child')),
            ),
          ),
        ),
        $createTableNodeWithDimensions(2, 2, true),
        $createHorizontalRuleNode(),
      );
      root.append(section);
    },
    {discrete: true},
  );

  editor.read(() => {
    const section = $getRoot().getFirstChildOrThrow();
    expect($getBlockId(section)).toBeNull();
    expect($isSectionNode(section)).toBe(true);
    if (!$isSectionNode(section)) {
      throw new Error('Expected a section');
    }
    const visit = (node: LexicalNode): void => {
      if ($isSectionNode(node)) {
        for (const child of node.getChildren()) visit(child);
        return;
      }
      if (($isElementNode(node) || $isDecoratorNode(node)) && !node.isInline()) {
        expect($getBlockId(node), node.getType()).not.toBeNull();
      }
      if ($isElementNode(node)) {
        for (const child of node.getChildren()) visit(child);
      }
    };
    for (const child of section.getChildren()) visit(child);
  });
});
