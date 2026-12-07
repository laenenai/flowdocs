import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $computeTableMap,
  $getTableCellNodeFromLexicalNode,
  $getTableNodeFromLexicalNodeOrThrow,
  $isTableCellNode,
  $isTableNode,
} from '@lexical/table';
import {
  $getNearestNodeFromDOMNode,
  $getNodeByKey,
} from 'lexical';
import {useEffect, useRef, useState, type JSX} from 'react';
import {createPortal} from 'react-dom';

import './table-resizer.css';

const EDGE_REACH = 7;
const MIN_COLUMN_WIDTH = 42;

type ResizeState = {
  columnIndex: number;
  widths: number[];
  tableKey: string;
};

/**
 * Drag the right edge of a cell to change its column width. Widths are
 * written to `TableNode.colWidths`, which the document schema already
 * validates and which survives collaborative editing and export.
 */
export function TableResizer(): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [handle, setHandle] = useState<{
    height: number;
    left: number;
    top: number;
    cell: HTMLElement;
  } | null>(null);
  const dragRef = useRef<{
    state: ResizeState;
    startX: number;
    startWidth: number;
    table: HTMLTableElement;
  } | null>(null);

  useEffect(() => {
    if (!editor.isEditable()) {
      return;
    }
    let detach: (() => void) | null = null;

    const attach = (root: HTMLElement | null) => {
      detach?.();
      detach = null;
      if (root === null) {
        return;
      }

      const onPointerMove = (event: PointerEvent) => {
        if (dragRef.current !== null) {
          return;
        }
        const target = event.target;
        if (!(target instanceof HTMLElement)) {
          return;
        }
        if (target.closest('.lce-table-resizer') !== null) {
          return;
        }
        const cell = target.closest('td,th');
        if (!(cell instanceof HTMLElement) || !root.contains(cell)) {
          setHandle(null);
          return;
        }
        const table = cell.closest('table');
        if (!(table instanceof HTMLTableElement)) {
          setHandle(null);
          return;
        }
        const previous = cell.previousElementSibling;
        const resizeCell =
          previous instanceof HTMLElement &&
          Math.abs(
            event.clientX - previous.getBoundingClientRect().right,
          ) <= EDGE_REACH
            ? previous
            : cell;
        const rect = resizeCell.getBoundingClientRect();
        if (Math.abs(event.clientX - rect.right) > EDGE_REACH) {
          setHandle(null);
          return;
        }
        const tableRect = table.getBoundingClientRect();
        setHandle({
          cell: resizeCell,
          height: tableRect.height,
          left: rect.right - 3,
          top: tableRect.top,
        });
      };

      const onScroll = () => {
        if (dragRef.current === null) {
          setHandle(null);
        }
      };

      root.addEventListener('pointermove', onPointerMove);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onScroll);

      detach = () => {
        root.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('scroll', onScroll, true);
        window.removeEventListener('resize', onScroll);
      };
    };

    const unregister = editor.registerRootListener(attach);
    return () => {
      unregister();
      detach?.();
    };
  }, [editor]);

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (handle === null) {
      return;
    }
    event.preventDefault();
    const state = editor.read(() => {
      const cellNode = $getNearestNodeFromDOMNode(handle.cell);
      if (!$isTableCellNode(cellNode)) {
        return null;
      }
      const tableNode = $getTableNodeFromLexicalNodeOrThrow(cellNode);
      const [, placement] = $computeTableMap(tableNode, cellNode, cellNode);
      const columnCount = tableNode.getColumnCount();
      const measured = handle.cell
        .closest('tr')
        ?.querySelectorAll<HTMLElement>(':scope > td, :scope > th');
      const widths =
        tableNode.getColWidths()?.slice() ??
        Array.from({length: columnCount}, (_, index) => {
          const element = measured?.[index];
          return element?.getBoundingClientRect().width ?? 120;
        });
      return {
        columnIndex: placement.startColumn,
        tableKey: tableNode.getKey(),
        widths,
      };
    });
    if (state === null) {
      return;
    }
    const table = handle.cell.closest('table');
    if (!(table instanceof HTMLTableElement)) {
      return;
    }
    const startWidth = state.widths[state.columnIndex] ?? 120;
    dragRef.current = {
      startWidth,
      startX: event.clientX,
      state,
      table,
    };

    const onMove = (moveEvent: PointerEvent) => {
      const drag = dragRef.current;
      if (drag === null) {
        return;
      }
      const delta = moveEvent.clientX - drag.startX;
      const width = Math.max(MIN_COLUMN_WIDTH, drag.startWidth + delta);
      drag.state.widths[drag.state.columnIndex] = width;
      setHandle((current) =>
        current === null ? current : {...current, left: current.left + delta},
      );
      drag.startX = moveEvent.clientX;
      drag.startWidth = width;
      const colgroup = drag.table.querySelector(':scope > colgroup');
      const col = colgroup?.children[drag.state.columnIndex];
      if (col instanceof HTMLElement) {
        col.style.width = `${width}px`;
      }
    };

    const onUp = () => {
      const drag = dragRef.current;
      dragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (drag === null) {
        return;
      }
      editor.update(
        () => {
          const tableNode = $getNodeByKey(drag.state.tableKey);
          if ($isTableNode(tableNode)) {
            tableNode.setColWidths(drag.state.widths);
          }
        },
        {discrete: true},
      );
      setHandle(null);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  if (handle === null) {
    return null;
  }

  return createPortal(
    <div
      aria-label="Resize column"
      className="lce-table-resizer"
      onPointerDown={startResize}
      role="separator"
      style={{
        height: `${Math.max(handle.height, 24)}px`,
        left: `${handle.left}px`,
        top: `${handle.top}px`,
      }}
    />,
    document.body,
  );
}
