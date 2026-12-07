import {buildEditorFromExtensions, defineExtension} from '@lexical/extension';
import {RichTextExtension} from '@lexical/rich-text';
import {
  $createTableNodeWithDimensions,
  $createTableSelectionFrom,
  $isTableCellNode,
  TableCellHeaderStates,
  TableExtension,
  type TableCellNode,
  type TableNode,
} from '@lexical/table';
import {
  $getRoot,
  $isElementNode,
  $setSelection,
  type LexicalEditor,
} from 'lexical';
import {describe, expect, it} from 'vitest';

import {
  $currentCellIsMerged,
  $deleteCurrentTable,
  $mergeSelectedCells,
  $setCellBackground,
  $setCellVerticalAlign,
  $toggleColumnHeader,
  $toggleFrozenColumn,
  $toggleFrozenRow,
  $toggleRowHeader,
  $toggleRowStriping,
  $unmergeSelectedCell,
} from './tableActions';

function editor(): LexicalEditor {
  return buildEditorFromExtensions(
    defineExtension({
      dependencies: [RichTextExtension, TableExtension],
      name: 'flowdoc-table-actions-test',
    }),
  );
}

function makeTable(instance: LexicalEditor): TableNode {
  let table: TableNode | null = null;
  instance.update(
    () => {
      $getRoot().clear();
      table = $createTableNodeWithDimensions(2, 2);
      $getRoot().append(table);
    },
    {discrete: true},
  );
  if (table === null) {
    throw new Error('table missing');
  }
  return table;
}

function rowCells(table: TableNode, rowIndex: number): TableCellNode[] {
  const row = table.getChildAtIndex(rowIndex);
  if (row === null || !$isElementNode(row)) {
    return [];
  }
  return row.getChildren().filter($isTableCellNode);
}

function selectCell(cell: TableCellNode): void {
  const paragraph = cell.getFirstChild();
  if (paragraph !== null && $isElementNode(paragraph)) {
    paragraph.selectStart();
  }
}

describe('table actions', () => {
  it('toggles the row and column header state', () => {
    const instance = editor();
    const table = makeTable(instance);
    instance.update(
      () => {
        const [cell] = rowCells(table, 0);
        if (cell === undefined) {
          throw new Error('cell missing');
        }
        const rowBefore = cell.hasHeaderState(TableCellHeaderStates.ROW);
        selectCell(cell);
        expect($toggleRowHeader()).toBe(true);
        const afterRow = rowCells(table, 0)[0];
        expect(afterRow?.hasHeaderState(TableCellHeaderStates.ROW)).toBe(
          !rowBefore,
        );
        if (afterRow === undefined) {
          throw new Error('row cell missing');
        }
        const columnBefore = afterRow.hasHeaderState(
          TableCellHeaderStates.COLUMN,
        );
        selectCell(afterRow);
        expect($toggleColumnHeader()).toBe(true);
        expect(
          rowCells(table, 0)[0]?.hasHeaderState(TableCellHeaderStates.COLUMN),
        ).toBe(!columnBefore);
      },
      {discrete: true},
    );
  });

  it('merges a two-cell selection and splits it again', () => {
    const instance = editor();
    const table = makeTable(instance);
    instance.update(
      () => {
        const [first, second] = rowCells(table, 0);
        if (first === undefined || second === undefined) {
          throw new Error('cells missing');
        }
        $setSelection($createTableSelectionFrom(table, first, second));
        expect($mergeSelectedCells()).toBe(true);
        const merged = rowCells(table, 0);
        expect(merged).toHaveLength(1);
        const cell = merged[0];
        if (cell === undefined) {
          throw new Error('merged cell missing');
        }
        expect(cell.getColSpan()).toBe(2);

        selectCell(cell);
        expect($currentCellIsMerged()).toBe(true);
        expect($unmergeSelectedCell()).toBe(true);
        expect(rowCells(table, 0)).toHaveLength(2);
      },
      {discrete: true},
    );
  });

  it('toggles frozen panes and row striping', () => {
    const instance = editor();
    const table = makeTable(instance);
    instance.update(
      () => {
        const [cell] = rowCells(table, 0);
        if (cell === undefined) {
          throw new Error('cell missing');
        }
        selectCell(cell);
        expect($toggleFrozenRow()).toBe(true);
        expect(table.getFrozenRows()).toBe(1);
        expect($toggleFrozenColumn()).toBe(true);
        expect(table.getFrozenColumns()).toBe(1);
        expect($toggleRowStriping()).toBe(true);
        expect(table.getRowStriping()).toBe(true);
      },
      {discrete: true},
    );
  });

  it('sets vertical alignment and background on the current cell', () => {
    const instance = editor();
    const table = makeTable(instance);
    instance.update(
      () => {
        const [cell] = rowCells(table, 0);
        if (cell === undefined) {
          throw new Error('cell missing');
        }
        selectCell(cell);
        expect($setCellVerticalAlign('middle')).toBe(true);
        expect(rowCells(table, 0)[0]?.getVerticalAlign()).toBe('middle');
        expect($setCellBackground('#fff3bf')).toBe(true);
        expect(rowCells(table, 0)[0]?.getBackgroundColor()).toBe('#fff3bf');
      },
      {discrete: true},
    );
  });

  it('deletes the current table', () => {
    const instance = editor();
    const table = makeTable(instance);
    instance.update(
      () => {
        const [cell] = rowCells(table, 0);
        if (cell === undefined) {
          throw new Error('cell missing');
        }
        selectCell(cell);
        expect($deleteCurrentTable()).toBe(true);
      },
      {discrete: true},
    );
    const tables = instance
      .getEditorState()
      .read(() => $getRoot().getChildren().filter((node) => node.getType() === 'table'));
    expect(tables).toHaveLength(0);
  });
});
