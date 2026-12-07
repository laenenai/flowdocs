import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $insertTableColumnAtSelection,
  $insertTableRowAtSelection,
  $isTableCellNode,
} from '@lexical/table';
import {
  $getNearestNodeFromDOMNode,
  $isElementNode,
} from 'lexical';
import {useEffect, useRef, useState, type JSX} from 'react';
import {createPortal} from 'react-dom';

import './table-hover-insert.css';

type HoveredCell = {
  cell: HTMLElement;
  cellRect: DOMRect;
  tableRect: DOMRect;
};

/**
 * Shows a small `+` beside the hovered row and above the hovered column.
 * Clicking inserts a row below or a column to the right. It is a lighter
 * version of the playground's hover actions: no drag reordering, no extra
 * drag-and-drop dependency.
 */
export function TableHoverInsert(): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [hovered, setHovered] = useState<HoveredCell | null>(null);
  const hideTimerRef = useRef<number | null>(null);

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

      const clearHideTimer = () => {
        if (hideTimerRef.current !== null) {
          window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = null;
        }
      };

      const scheduleHide = () => {
        clearHideTimer();
        hideTimerRef.current = window.setTimeout(() => {
          hideTimerRef.current = null;
          setHovered(null);
        }, 140);
      };

      const onPointerMove = (event: PointerEvent) => {
        const target = event.target;
        if (!(target instanceof HTMLElement)) {
          return;
        }
        if (target.closest('.lce-table-hover-handle') !== null) {
          clearHideTimer();
          return;
        }
        const cell = target.closest('td,th');
        if (!(cell instanceof HTMLElement) || !root.contains(cell)) {
          scheduleHide();
          return;
        }
        const table = cell.closest('table');
        if (!(table instanceof HTMLTableElement)) {
          scheduleHide();
          return;
        }
        clearHideTimer();
        setHovered({
          cell,
          cellRect: cell.getBoundingClientRect(),
          tableRect: table.getBoundingClientRect(),
        });
      };

      const onLeave = () => scheduleHide();
      const onScroll = () => setHovered(null);

      root.addEventListener('pointermove', onPointerMove);
      root.addEventListener('pointerleave', onLeave);
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', onScroll);

      detach = () => {
        clearHideTimer();
        root.removeEventListener('pointermove', onPointerMove);
        root.removeEventListener('pointerleave', onLeave);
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

  const insert = (cell: HTMLElement, direction: 'row' | 'column') => {
    editor.update(
      () => {
        const node = $getNearestNodeFromDOMNode(cell);
        if (!$isTableCellNode(node)) {
          return;
        }
        const paragraph = node.getFirstChild();
        if (paragraph !== null && $isElementNode(paragraph)) {
          paragraph.selectStart();
        }
        if (direction === 'row') {
          $insertTableRowAtSelection(true);
        } else {
          $insertTableColumnAtSelection(true);
        }
      },
      {discrete: true},
    );
    editor.focus();
    setHovered(null);
  };

  if (hovered === null) {
    return null;
  }

  const rowLeft = Math.max(4, hovered.tableRect.left - 20);
  const rowTop = hovered.cellRect.top + hovered.cellRect.height / 2 - 9;
  const columnLeft = hovered.cellRect.left + hovered.cellRect.width / 2 - 9;
  const columnTop = Math.max(4, hovered.tableRect.top - 20);

  return createPortal(
    <>
      <button
        aria-label="Insert row below"
        className="lce-table-hover-handle"
        onClick={() => insert(hovered.cell, 'row')}
        onMouseDown={(event) => event.preventDefault()}
        style={{left: `${rowLeft}px`, top: `${rowTop}px`}}
        title="Insert row below"
        type="button"
      >
        +
      </button>
      <button
        aria-label="Insert column right"
        className="lce-table-hover-handle"
        onClick={() => insert(hovered.cell, 'column')}
        onMouseDown={(event) => event.preventDefault()}
        style={{left: `${columnLeft}px`, top: `${columnTop}px`}}
        title="Insert column right"
        type="button"
      >
        +
      </button>
    </>,
    document.body,
  );
}
