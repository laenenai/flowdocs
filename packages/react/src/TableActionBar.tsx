import {useLexicalComposerContext} from '@lexical/react/LexicalComposerContext';
import {
  $deleteTableColumnAtSelection,
  $deleteTableRowAtSelection,
  $getTableCellNodeFromLexicalNode,
  $getTableNodeFromLexicalNodeOrThrow,
  $insertTableColumnAtSelection,
  $insertTableRowAtSelection,
  $isTableCellNode,
  $isTableSelection,
} from '@lexical/table';
import {$getSelection, $isRangeSelection} from 'lexical';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {createPortal} from 'react-dom';
import {
  $currentTableCell,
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
} from './table/tableActions';
import './table-action-bar.css';

/** Gap kept between the toolbar and the table it belongs to. */
const TABLE_OFFSET = 6;
/** Smallest distance kept between the toolbar and the viewport edges. */
const VIEWPORT_MARGIN = 8;

type TableActionBarAnchor = {
  /** Viewport rectangle of the cell holding the caret. */
  cellRect: DOMRect;
  /** Viewport rectangle of the table element. */
  tableRect: DOMRect;
  /** A table selection spans at least two cells. */
  canMerge: boolean;
  /** The caret's cell spans more than one grid slot. */
  canUnmerge: boolean;
};

type TableActionBarPosition = {
  left: number;
  top: number;
};

type TableActionBarButtonProps = {
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  label: string;
  onClick: () => void;
};

function TableActionBarButton({
  children,
  danger,
  disabled = false,
  label,
  onClick,
}: TableActionBarButtonProps): JSX.Element {
  return (
    <button
      aria-label={label}
      className={
        danger
          ? 'lce-table-actions-button lce-table-actions-button--danger'
          : 'lce-table-actions-button'
      }
      disabled={disabled}
      onClick={onClick}
      onMouseDown={(event) => {
        // Keep the caret in the table while pressing an action.
        event.preventDefault();
      }}
      title={label}
      type="button"
    >
      {children}
    </button>
  );
}

/**
 * A compact action bar that floats next to the table containing the caret.
 * Rendered in a portal on <body> so it can use `position: fixed` without
 * escaping the editor's stacking context. It hides whenever the selection is
 * outside a table, the table is no longer in the document, or the browser
 * selection has left the editor.
 */
export function TableActionBar(): JSX.Element | null {
  const [editor] = useLexicalComposerContext();
  const [anchor, setAnchor] = useState<TableActionBarAnchor | null>(null);
  const [position, setPosition] = useState<TableActionBarPosition>({
    left: 0,
    top: 0,
  });
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const optionsRef = useRef<HTMLDivElement | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);

  const update = useCallback((): void => {
    const rootElement = editor.getRootElement();
    const domSelection = window.getSelection();

    if (
      rootElement === null ||
      domSelection === null ||
      domSelection.rangeCount === 0
    ) {
      setAnchor(null);
      return;
    }

    const range = domSelection.getRangeAt(0);
    if (
      !rootElement.contains(range.startContainer) ||
      !rootElement.contains(range.endContainer)
    ) {
      setAnchor(null);
      return;
    }

    const keys = editor.getEditorState().read(() => {
      const selection = $getSelection();
      if ($isTableSelection(selection)) {
        const cells = selection.getNodes().filter($isTableCellNode);
        const cell = cells.at(-1);
        if (cell === undefined) {
          return null;
        }
        return {
          canMerge: cells.length > 1,
          canUnmerge: false,
          cellKey: cell.getKey(),
          tableKey: $getTableNodeFromLexicalNodeOrThrow(cell).getKey(),
        };
      }
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
        return null;
      }
      const anchorCell = $getTableCellNodeFromLexicalNode(
        selection.anchor.getNode(),
      );
      const focusCell = $getTableCellNodeFromLexicalNode(
        selection.focus.getNode(),
      );
      if (anchorCell === null || focusCell === null) {
        return null;
      }
      const tableKey =
        $getTableNodeFromLexicalNodeOrThrow(anchorCell).getKey();
      if ($getTableNodeFromLexicalNodeOrThrow(focusCell).getKey() !== tableKey) {
        return null;
      }
      return {
        canMerge: false,
        canUnmerge: anchorCell.getColSpan() > 1 || anchorCell.getRowSpan() > 1,
        cellKey: anchorCell.getKey(),
        tableKey,
      };
    });

    if (keys === null) {
      setAnchor(null);
      return;
    }

    const cellElement = editor.getElementByKey(keys.cellKey);
    const tableNodeElement = editor.getElementByKey(keys.tableKey);
    // With horizontal scrolling enabled the table node maps to a wrapper, so
    // locate the real <table> inside it for the right edge.
    const tableElement =
      tableNodeElement instanceof HTMLTableElement
        ? tableNodeElement
        : (tableNodeElement?.querySelector('table') ?? null);

    if (
      cellElement === null ||
      tableElement === null ||
      !cellElement.isConnected ||
      !tableElement.isConnected ||
      !rootElement.contains(cellElement) ||
      !rootElement.contains(tableElement)
    ) {
      setAnchor(null);
      return;
    }

    setAnchor({
      canMerge: keys.canMerge,
      canUnmerge: keys.canUnmerge,
      cellRect: cellElement.getBoundingClientRect(),
      tableRect: tableElement.getBoundingClientRect(),
    });
  }, [editor]);

  // The toolbar size is only measurable once it is in the DOM, so clamping to
  // the viewport and avoiding the active cell runs before paint.
  useLayoutEffect(() => {
    if (anchor === null) {
      return;
    }
    const element = toolbarRef.current;
    if (element === null) {
      return;
    }

    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - VIEWPORT_MARGIN - width,
    );
    const left = Math.min(
      Math.max(anchor.tableRect.right - width, VIEWPORT_MARGIN),
      maxLeft,
    );

    const maxTop = Math.max(
      VIEWPORT_MARGIN,
      window.innerHeight - VIEWPORT_MARGIN - height,
    );
    const clampTop = (value: number): number =>
      Math.min(Math.max(value, VIEWPORT_MARGIN), maxTop);
    const overlapsCellHorizontally =
      left < anchor.cellRect.right && left + width > anchor.cellRect.left;

    // Prefer the table's top-right corner. If clamping pushes the bar over the
    // active cell (a table near the top of the viewport), try below the table
    // and then the viewport edges, keeping whichever overlaps the cell least.
    const candidates = [
      anchor.tableRect.top - TABLE_OFFSET - height,
      anchor.tableRect.bottom + TABLE_OFFSET,
      window.innerHeight - VIEWPORT_MARGIN - height,
      VIEWPORT_MARGIN,
    ];
    let top = clampTop(candidates[0]);
    let leastOverlap = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      const next = clampTop(candidate);
      const overlap = overlapsCellHorizontally
        ? Math.max(
            0,
            Math.min(next + height, anchor.cellRect.bottom) -
              Math.max(next, anchor.cellRect.top),
          )
        : 0;
      if (overlap < leastOverlap) {
        leastOverlap = overlap;
        top = next;
      }
      if (overlap === 0) {
        break;
      }
    }

    setPosition((current) =>
      current.left === left && current.top === top
        ? current
        : {left, top},
    );
  }, [anchor]);

  useEffect(() => {
    update();

    document.addEventListener('selectionchange', update);
    window.addEventListener('resize', update);
    // Capture phase so scrolling the table wrapper or page repositions the bar.
    window.addEventListener('scroll', update, true);
    const unregisterUpdateListener = editor.registerUpdateListener(() => {
      update();
    });
    // Reposition when the editor box itself reflows (panel toggles, content
    // growth) even when no selection, scroll, or resize event fires.
    const rootElement = editor.getRootElement();
    const resizeObserver = new ResizeObserver(() => {
      update();
    });
    if (rootElement !== null) {
      resizeObserver.observe(rootElement);
    }

    return () => {
      document.removeEventListener('selectionchange', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      resizeObserver.disconnect();
      unregisterUpdateListener();
    };
  }, [editor, update]);

  useEffect(() => {
    if (!optionsOpen) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        (optionsRef.current?.contains(target) ||
          toolbarRef.current?.contains(target))
      ) {
        return;
      }
      setOptionsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOptionsOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [optionsOpen]);

  if (anchor === null) {
    return null;
  }

  const runTableAction = (action: () => void) => {
    editor.update(
      () => {
        const selection = $getSelection();
        if (
          (!$isRangeSelection(selection) && !$isTableSelection(selection)) ||
          ($isRangeSelection(selection) && !selection.isCollapsed())
        ) {
          return;
        }
        if ($currentTableCell() === null) {
          return;
        }
        action();
      },
      {discrete: true},
    );
  };

  return createPortal(
    <div
      aria-label="Table actions"
      className="lce-table-actions"
      onMouseDown={(event) => {
        // Keep the editor selection while pressing a table action.
        event.preventDefault();
      }}
      ref={toolbarRef}
      role="toolbar"
      style={{left: `${position.left}px`, top: `${position.top}px`}}
    >
      <TableActionBarButton
        label="Add row below"
        onClick={() => runTableAction(() => $insertTableRowAtSelection(true))}
      >
        <span aria-hidden="true">+ Row</span>
      </TableActionBarButton>
      <TableActionBarButton
        label="Add column right"
        onClick={() => runTableAction(() => $insertTableColumnAtSelection(true))}
      >
        <span aria-hidden="true">+ Col</span>
      </TableActionBarButton>
      <TableActionBarButton
        danger
        label="Delete row"
        onClick={() => runTableAction(() => $deleteTableRowAtSelection())}
      >
        <span aria-hidden="true">− Row</span>
      </TableActionBarButton>
      <TableActionBarButton
        danger
        label="Delete column"
        onClick={() => runTableAction(() => $deleteTableColumnAtSelection())}
      >
        <span aria-hidden="true">− Col</span>
      </TableActionBarButton>
      <TableActionBarButton
        label="Table options"
        onClick={() => setOptionsOpen((open) => !open)}
      >
        <span aria-hidden="true">Options</span>
      </TableActionBarButton>
      {optionsOpen ? (
        <div
          aria-label="Table options"
          className="lce-table-options"
          ref={optionsRef}
          role="menu"
        >
          <button
            onClick={() => {
              runTableAction(() => $toggleRowHeader());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Toggle header row
          </button>
          <button
            onClick={() => {
              runTableAction(() => $toggleColumnHeader());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Toggle header column
          </button>
          <button
            disabled={!anchor.canMerge}
            onClick={() => {
              runTableAction(() => $mergeSelectedCells());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Merge cells
          </button>
          <button
            disabled={!anchor.canUnmerge}
            onClick={() => {
              runTableAction(() => $unmergeSelectedCell());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Unmerge cell
          </button>
          <button
            onClick={() => {
              runTableAction(() => $toggleFrozenRow());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Freeze first row
          </button>
          <button
            onClick={() => {
              runTableAction(() => $toggleFrozenColumn());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Freeze first column
          </button>
          <button
            onClick={() => {
              runTableAction(() => $toggleRowStriping());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Toggle row striping
          </button>
          <div className="lce-table-options-group" role="group">
            <span className="lce-table-options-label">Align</span>
            {(['top', 'middle', 'bottom'] as const).map((align) => (
              <button
                key={align}
                onClick={() => {
                  runTableAction(() => $setCellVerticalAlign(align));
                  setOptionsOpen(false);
                }}
                role="menuitem"
                type="button"
              >
                {align}
              </button>
            ))}
          </div>
          <button
            className="lce-table-options-danger"
            onClick={() => {
              runTableAction(() => $deleteCurrentTable());
              setOptionsOpen(false);
            }}
            role="menuitem"
            type="button"
          >
            Delete table
          </button>
          <div className="lce-table-options-group" role="group">
            <span className="lce-table-options-label">Fill</span>
            <button
              aria-label="No fill"
              className="lce-table-swatch lce-table-swatch--none"
              onClick={() => {
                runTableAction(() => $setCellBackground(null));
                setOptionsOpen(false);
              }}
              role="menuitem"
              type="button"
            />
            {['#fff3bf', '#d3f9d8', '#d0ebff', '#f1f3f5'].map((color) => (
              <button
                aria-label={`Fill ${color}`}
                className="lce-table-swatch"
                key={color}
                onClick={() => {
                  runTableAction(() => $setCellBackground(color));
                  setOptionsOpen(false);
                }}
                role="menuitem"
                style={{backgroundColor: color}}
                type="button"
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
