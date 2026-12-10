import {$createCodeNode} from '@lexical/code-core';
import {
  $createHorizontalRuleNode,
  BlockIdExtension,
  buildEditorFromExtensions,
} from '@lexical/extension';
import {$createListItemNode, $createListNode} from '@lexical/list';
import {$createHeadingNode, $createQuoteNode} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  type TableCellNode,
  type TableRowNode,
} from '@lexical/table';
import {
  $createParagraphNode,
  $createTextNode,
  $getDocument,
  $getRoot,
  DecoratorNode,
  defineExtension,
  IS_BOLD,
  type EditorConfig,
  type LexicalNode,
} from 'lexical';
import {describe, expect, it} from 'vitest';
import type {CanonicalBlock} from 'flowdoc-canonical';

import {createHeadlessEditor} from '../editor.js';
import {$createHostAnchorNode} from '../host-anchor-node.js';
import {$blockFromCanonical, $blockToCanonical} from './blocks.js';
import {CanonicalMissingBlockIdError, CanonicalUnsupportedNodeError} from './errors.js';
import {CANONICAL_BLOCK_HANDLERS} from './registry.js';

const ctx = {
  assets: () => undefined,
  requireAssetHashes: false,
};

/** Convert a node, hydrate its canonical block, and require both to match. */
function roundTrip(nodeFactory: () => LexicalNode): ReturnType<
  typeof $blockToCanonical
> {
  const editor = createHeadlessEditor();
  let first!: ReturnType<typeof $blockToCanonical>;
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      root.append(nodeFactory());
    },
    {discrete: true},
  );
  first = editor.read('latest', () => {
    const node = $getRoot().getFirstChildOrThrow();
    return $blockToCanonical(node, ctx);
  });
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      root.append($blockFromCanonical(first, ctx));
    },
    {discrete: true},
  );
  const second = editor.read('latest', () =>
    $blockToCanonical($getRoot().getFirstChildOrThrow(), ctx),
  );
  expect(second).toEqual(first);
  return first;
}

class TestWidgetNode extends DecoratorNode<null> {
  $config() {
    return this.config('test-widget', {extends: DecoratorNode});
  }

  static clone(node: TestWidgetNode): TestWidgetNode {
    return new TestWidgetNode(node.__key);
  }

  createDOM(_config: EditorConfig): HTMLElement {
    return $getDocument().createElement('div');
  }

  updateDOM(): false {
    return false;
  }

  decorate(): null {
    return null;
  }

  isInline(): boolean {
    return false;
  }
}

function createWidgetEditor() {
  return buildEditorFromExtensions(
    defineExtension({
      name: 'test/unknown-block',
      nodes: () => [TestWidgetNode],
      dependencies: [BlockIdExtension],
    }),
  );
}

describe('$blockToCanonical', () => {
  it('round-trips a paragraph with bold text and keeps its id', () => {
    const block = roundTrip(() =>
      $createParagraphNode().append(
        $createTextNode('Hello').setFormat(IS_BOLD),
      ),
    );

    expect(block.type).toBe('paragraph');
    expect(block.id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(block.content).toEqual([
      {type: 'text', text: 'Hello', marks: ['bold']},
    ]);
  });

  it('keeps a heading level', () => {
    const block = roundTrip(() =>
      $createHeadingNode('h3').append($createTextNode('Title')),
    );

    expect(block).toMatchObject({
      type: 'heading',
      attrs: {level: 3},
      content: [{type: 'text', text: 'Title'}],
    });
  });

  it('keeps the paragraph children of a quote', () => {
    const block = roundTrip(() => {
      const quote = $createQuoteNode();
      quote.append(
        $createParagraphNode().append($createTextNode('first')),
        $createParagraphNode().append($createTextNode('second')),
      );
      return quote;
    });

    expect(block.type).toBe('quote');
    expect(block.children?.map((child) => child.type)).toEqual([
      'paragraph',
      'paragraph',
    ]);
    expect(block.children?.[1].content).toEqual([
      {type: 'text', text: 'second'},
    ]);
  });

  it('keeps a code block language', () => {
    const block = roundTrip(() =>
      $createCodeNode('typescript').append(
        $createTextNode('const value = 1;'),
      ),
    );

    expect(block).toMatchObject({
      type: 'code',
      attrs: {language: 'typescript'},
      content: [{type: 'text', text: 'const value = 1;'}],
    });
  });

  it('keeps bulleted list items', () => {
    const block = roundTrip(() =>
      $createListNode('bullet').append(
        $createListItemNode().append($createTextNode('one')),
        $createListItemNode().append($createTextNode('two')),
      ),
    );

    expect(block.type).toBe('bulleted-list');
    expect(block.attrs).toEqual({listType: 'bullet'});
    expect(block.children?.map((item) => item.content)).toEqual([
      [{type: 'text', text: 'one'}],
      [{type: 'text', text: 'two'}],
    ]);
  });

  it('keeps a numbered list start', () => {
    const block = roundTrip(() =>
      $createListNode('number', 3).append(
        $createListItemNode().append($createTextNode('three')),
        $createListItemNode().append($createTextNode('four')),
      ),
    );

    expect(block.type).toBe('numbered-list');
    expect(block.attrs).toEqual({listType: 'number', start: 3});
  });

  it('keeps check list checked state', () => {
    const block = roundTrip(() =>
      $createListNode('check').append(
        $createListItemNode(true).append($createTextNode('done')),
        $createListItemNode(false).append($createTextNode('todo')),
      ),
    );

    expect(block.type).toBe('check-list');
    expect(block.attrs).toEqual({listType: 'check'});
    expect(block.children?.[0].attrs).toMatchObject({checked: true});
    expect(block.children?.[1].attrs).toMatchObject({checked: false});
  });

  it('keeps a nested list as a child block of its item', () => {
    const block = roundTrip(() => {
      const nested = $createListNode('number').append(
        $createListItemNode().append($createTextNode('child')),
      );
      return $createListNode('bullet').append(
        $createListItemNode().append($createTextNode('parent'), nested),
      );
    });

    expect(block.type).toBe('bulleted-list');
    const item = block.children?.[0];
    expect(item?.type).toBe('list-item');
    expect(item?.content).toEqual([{type: 'text', text: 'parent'}]);
    expect(item?.children?.[0]).toMatchObject({
      type: 'numbered-list',
      children: [
        {
          type: 'list-item',
          content: [{type: 'text', text: 'child'}],
        },
      ],
    });
  });

  it('round-trips a table with spans and headers', () => {
    const block = roundTrip(() => {
      const table = $createTableNodeWithDimensions(2, 3, true);
      const firstRow = table.getChildAtIndex(0) as TableRowNode;
      const firstCell = firstRow.getChildAtIndex(1) as TableCellNode;
      firstCell.setRowSpan(2);
      const secondRow = table.getChildAtIndex(1) as TableRowNode;
      const secondRowCell = secondRow.getChildAtIndex(2) as TableCellNode;
      secondRowCell.setColSpan(2);
      return table;
    });

    expect(block.type).toBe('table');
    const rows = block.children ?? [];
    expect(rows.map((row) => row.type)).toEqual(['table-row', 'table-row']);
    const headerCell = rows[0]?.children?.[1];
    expect(headerCell?.attrs).toMatchObject({
      colSpan: 1,
      rowSpan: 2,
      header: true,
    });
    const dataCell = rows[1]?.children?.[2];
    expect(dataCell?.attrs).toMatchObject({
      colSpan: 2,
      header: false,
    });
  });

  it('round-trips an empty table cell as children: []', () => {
    const canonical: CanonicalBlock = {
      id: 'tbl_empty',
      type: 'table',
      attrs: {},
      children: [
        {
          id: 'row_empty',
          type: 'table-row',
          attrs: {},
          children: [
            {
              id: 'cell_empty',
              type: 'table-cell',
              attrs: {colSpan: 1, rowSpan: 1, header: false},
              children: [],
            },
          ],
        },
      ],
    };

    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append($blockFromCanonical(canonical, ctx));
      },
      {discrete: true},
    );

    const projected = editor.read('latest', () =>
      $blockToCanonical($getRoot().getFirstChildOrThrow(), ctx),
    );

    expect(projected).toEqual(canonical);
  });

  it('projects a live table with an empty cell as children: []', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        root.append($createTableNodeWithDimensions(1, 1, false));
      },
      {discrete: true},
    );

    const table = editor.read('latest', () =>
      $blockToCanonical($getRoot().getFirstChildOrThrow(), ctx),
    );
    const cell = table.children?.[0]?.children?.[0];

    expect(cell).toMatchObject({type: 'table-cell', attrs: {colSpan: 1}});
    expect(cell?.children).toEqual([]);
  });

  it('round-trips a horizontal rule', () => {
    const block = roundTrip(() => $createHorizontalRuleNode());

    expect(block.type).toBe('horizontalrule');
    expect(block.content).toBeUndefined();
    expect(block.children).toBeUndefined();
  });

  it('round-trips a block host anchor', () => {
    const ref = Buffer.from('0123456789abcdef').toString('base64url');
    const block = roundTrip(() =>
      $createHostAnchorNode({
        anchorType: 'claim',
        ref,
        label: 'Claim A',
        display: 'block',
      }),
    );

    expect(block).toEqual({
      id: block.id,
      type: 'host-anchor',
      attrs: {
        anchorType: 'claim',
        ref,
        label: 'Claim A',
        display: 'block',
      },
    });
  });

  it('throws for a paragraph with no block id', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(() =>
          $blockToCanonical($createParagraphNode(), ctx),
        ).toThrow(CanonicalMissingBlockIdError);
      },
      {discrete: true},
    );
  });

  it('preserves an unknown block in meta.lexical', () => {
    const editor = createWidgetEditor();
    editor.update(
      () => {
        $getRoot().clear();
        $getRoot().append(new TestWidgetNode());
      },
      {discrete: true},
    );

    const block = editor.read('latest', () =>
      $blockToCanonical($getRoot().getFirstChildOrThrow(), ctx),
    );

    expect(block).toMatchObject({
      type: 'test-widget',
      attrs: {},
      meta: {lexical: {type: 'test-widget', version: 1}},
    });
    expect(block.id).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('fails loudly when hydrating an unknown block', () => {
    const editor = createHeadlessEditor();
    editor.update(
      () => {
        expect(() =>
          $blockFromCanonical(
            {
              id: 'blk_unknown',
              type: 'test-widget',
              attrs: {},
              meta: {lexical: {type: 'test-widget', version: 1}},
            },
            ctx,
          ),
        ).toThrow(CanonicalUnsupportedNodeError);
      },
      {discrete: true},
    );
  });

  it('hydrates every canonical block type the registry produces', () => {
    const samples: CanonicalBlock[] = [
      {id: 'b1', type: 'paragraph', attrs: {}},
      {id: 'b2', type: 'heading', attrs: {level: 2}},
      {id: 'b3', type: 'quote', attrs: {}, children: []},
      {id: 'b4', type: 'code', attrs: {language: null}},
      {id: 'b5', type: 'bulleted-list', attrs: {listType: 'bullet'}, children: []},
      {
        id: 'b6',
        type: 'numbered-list',
        attrs: {listType: 'number', start: 3},
        children: [],
      },
      {id: 'b7', type: 'check-list', attrs: {listType: 'check'}, children: []},
      {id: 'b8', type: 'list-item', attrs: {checked: null, value: 0}},
      {id: 'b9', type: 'table', attrs: {}, children: []},
      {id: 'b10', type: 'table-row', attrs: {}, children: []},
      {
        id: 'b11',
        type: 'table-cell',
        attrs: {colSpan: 1, rowSpan: 1, header: false},
        children: [],
      },
      {id: 'b12', type: 'horizontalrule', attrs: {}},
      {
        id: 'b13',
        type: 'host-anchor',
        attrs: {
          anchorType: 'claim',
          ref: 'r',
          label: 'L',
          display: 'block',
        },
      },
    ];

    const editor = createHeadlessEditor();
    editor.update(
      () => {
        for (const sample of samples) {
          expect(
            () => $blockFromCanonical(sample, ctx),
            sample.type,
          ).not.toThrow();
        }
      },
      {discrete: true},
    );

    const produced = new Set(
      [...CANONICAL_BLOCK_HANDLERS.values()].flatMap(
        (handler) => handler.canonicalTypes,
      ),
    );
    expect(samples.map((sample) => sample.type).sort()).toEqual(
      [...produced].sort(),
    );
  });
});
