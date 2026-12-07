import {
  $computeTableMap,
  $getTableCellNodeFromLexicalNode,
  $getTableNodeFromLexicalNodeOrThrow,
  $getTableRowIndexFromTableCellNode,
  $isTableCellNode,
  $isTableSelection,
  $mergeCells,
  $setTableColumnIsHeader,
  $setTableRowIsHeader,
  $unmergeCell,
  TableCellHeaderStates,
  type TableCellNode,
} from '@lexical/table';
import {$getSelection, $isRangeSelection} from 'lexical';

/** The cell the caret or table selection is in, if any. */
export function $currentTableCell(): TableCellNode | null {
  const selection = $getSelection();
  if ($isTableSelection(selection)) {
    const cells = selection.getNodes().filter($isTableCellNode);
    return cells.at(-1) ?? null;
  }
  if ($isRangeSelection(selection)) {
    return $getTableCellNodeFromLexicalNode(selection.anchor.getNode());
  }
  return null;
}

/** Toggle the header state of the row holding the caret. */
export function $toggleRowHeader(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  const table = $getTableNodeFromLexicalNodeOrThrow(cell);
  const rowIndex = $getTableRowIndexFromTableCellNode(cell);
  $setTableRowIsHeader(
    table,
    rowIndex,
    !cell.hasHeaderState(TableCellHeaderStates.ROW),
  );
  return true;
}

/** Toggle the header state of the column holding the caret. */
export function $toggleColumnHeader(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  const table = $getTableNodeFromLexicalNodeOrThrow(cell);
  // The visual column index comes from the table map; a merged neighbour
  // makes the index among the row's children diverge from the grid index.
  const [, placement] = $computeTableMap(table, cell, cell);
  $setTableColumnIsHeader(
    table,
    placement.startColumn,
    !cell.hasHeaderState(TableCellHeaderStates.COLUMN),
  );
  return true;
}

/** Merge every cell in a table selection. */
export function $mergeSelectedCells(): boolean {
  const selection = $getSelection();
  if (!$isTableSelection(selection)) {
    return false;
  }
  const cells = selection.getNodes().filter($isTableCellNode);
  if (cells.length < 2) {
    return false;
  }
  return $mergeCells(cells) !== null;
}

/** Split the merged cell holding the caret. */
export function $unmergeSelectedCell(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  $unmergeCell();
  return true;
}

/** Remove the whole table holding the caret. */
export function $deleteCurrentTable(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  $getTableNodeFromLexicalNodeOrThrow(cell).remove();
  return true;
}

/** Every cell in a table selection, or the caret's cell. */
export function $selectedTableCells(): TableCellNode[] {
  const selection = $getSelection();
  if ($isTableSelection(selection)) {
    return selection.getNodes().filter($isTableCellNode);
  }
  const cell = $currentTableCell();
  return cell === null ? [] : [cell];
}

/** Toggle freezing the first row (single header row stays visible). */
export function $toggleFrozenRow(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  const table = $getTableNodeFromLexicalNodeOrThrow(cell);
  table.setFrozenRows(table.getFrozenRows() > 0 ? 0 : 1);
  return true;
}

/** Toggle freezing the first column. */
export function $toggleFrozenColumn(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  const table = $getTableNodeFromLexicalNodeOrThrow(cell);
  table.setFrozenColumns(table.getFrozenColumns() > 0 ? 0 : 1);
  return true;
}

/** Toggle zebra striping on the table. */
export function $toggleRowStriping(): boolean {
  const cell = $currentTableCell();
  if (cell === null) {
    return false;
  }
  const table = $getTableNodeFromLexicalNodeOrThrow(cell);
  table.setRowStriping(!table.getRowStriping());
  return true;
}

/** Set the vertical alignment of the selected cells or the caret's cell. */
export function $setCellVerticalAlign(
  align: 'top' | 'middle' | 'bottom' | null,
): boolean {
  const cells = $selectedTableCells();
  if (cells.length === 0) {
    return false;
  }
  for (const cell of cells) {
    cell.setVerticalAlign(align);
  }
  return true;
}

/** Set the background color of the selected cells or the caret's cell. */
export function $setCellBackground(color: string | null): boolean {
  const cells = $selectedTableCells();
  if (cells.length === 0) {
    return false;
  }
  for (const cell of cells) {
    cell.setBackgroundColor(color);
  }
  return true;
}

/** True when the caret's cell spans more than one grid slot. */
export function $currentCellIsMerged(): boolean {
  const cell = $currentTableCell();
  return cell !== null && (cell.getColSpan() > 1 || cell.getRowSpan() > 1);
}
