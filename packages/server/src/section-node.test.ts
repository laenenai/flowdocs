import {$getBlockId} from '@lexical/extension';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$createTableNodeWithDimensions} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $isElementNode,
  type LexicalEditor,
} from 'lexical';
import {beforeEach, describe, expect, it} from 'vitest';

import {createHeadlessEditor} from './editor.js';
import {
  $createSectionNode,
  $isSectionNode,
  SectionNode,
} from './section-node.js';
import {$walkDocumentBlocks} from './section-walk.js';

let editor: LexicalEditor;

function seedSectionedDocument(): void {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const finance = $createSectionNode({
        sectionKey: 'finance',
        label: 'Finance',
        instructions: 'Budget, assumptions, and financial risks.',
      });
      root.append(finance);
      finance.append(
        $createParagraphNode().append($createTextNode('Finance intro')),
        $createListNode('bullet').append(
          $createListItemNode().append($createTextNode('First item')),
        ),
        $createTableNodeWithDimensions(1, 2, true),
      );
      root.append($createSectionNode({sectionKey: 'legal', label: 'Legal'}));
    },
    {discrete: true},
  );
}

beforeEach(() => {
  editor = createHeadlessEditor();
});

describe('SectionNode', () => {
  it('round-trips a SectionNode through JSON and refuses nested sections/text', () => {
    editor.update(() => {
      const section = $createSectionNode({
        sectionKey: 'finance',
        label: 'Finance',
        instructions: 'Budget',
      });
      const json = section.exportJSON();
      expect(json).toMatchObject({
        type: 'section',
        version: 1,
        sectionKey: 'finance',
        label: 'Finance',
        instructions: 'Budget',
      });

      const imported = SectionNode.importJSON(json);
      expect($isSectionNode(imported)).toBe(true);
      expect(imported.getSectionKey()).toBe('finance');
      expect(imported.getLabel()).toBe('Finance');
      expect(imported.getInstructions()).toBe('Budget');

      expect(section.canContain($createTextNode('x'))).toBe(false);
      expect(
        section.canContain(
          $createSectionNode({sectionKey: 'legal', label: 'Legal'}),
        ),
      ).toBe(false);
      expect(section.canContain($createParagraphNode())).toBe(true);
      expect(section.collapseAtStart()).toBe(false);
      expect(section.canBeEmpty()).toBe(true);
    });
  });

  it('treats missing instructions as null', () => {
    editor.update(() => {
      const section = $createSectionNode({
        sectionKey: 'legal',
        label: 'Legal',
      });
      expect(section.getInstructions()).toBeNull();
      expect(section.exportJSON()).toMatchObject({
        sectionKey: 'legal',
        label: 'Legal',
        instructions: null,
      });
    });
  });

  it('gives the section wrapper no block id but gives nested lists and tables one', () => {
    seedSectionedDocument();

    editor.read(() => {
      const section = $getRoot().getFirstChildOrThrow();
      expect($isSectionNode(section)).toBe(true);
      if (!$isSectionNode(section)) {
        throw new Error('Expected a section');
      }

      expect($getBlockId(section)).toBeNull();
      expect($getBlockId(section.getChildAtIndex(0)!)).not.toBeNull();
      expect($getBlockId(section.getChildAtIndex(1)!)).not.toBeNull(); // list
      expect($getBlockId(section.getChildAtIndex(2)!)).not.toBeNull(); // table

      const list = section.getChildAtIndex(1)!;
      if ($isElementNode(list)) {
        expect($getBlockId(list.getChildAtIndex(0)!)).not.toBeNull();
      }
    });
  });

  it('walks section children with their key and flat root blocks with null', () => {
    seedSectionedDocument();

    editor.read(() => {
      expect(
        $walkDocumentBlocks().map(({sectionKey, node}) => ({
          sectionKey,
          type: node.getType(),
        })),
      ).toEqual([
        {sectionKey: 'finance', type: 'paragraph'},
        {sectionKey: 'finance', type: 'list'},
        {sectionKey: 'finance', type: 'table'},
      ]);
    });
  });

  it('keeps a flat document flat in the traversal', () => {
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append(
          $createParagraphNode().append($createTextNode('Flat intro')),
          $createListNode('number').append(
            $createListItemNode().append($createTextNode('Step')),
          ),
        );
      },
      {discrete: true},
    );

    editor.read(() => {
      expect(
        $walkDocumentBlocks().map(({sectionKey, node}) => ({
          sectionKey,
          type: node.getType(),
        })),
      ).toEqual([
        {sectionKey: null, type: 'paragraph'},
        {sectionKey: null, type: 'list'},
      ]);
    });
  });
});
