import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';

import './table-size-picker.css';

const VIEWPORT_MARGIN = 12;
const DEFAULT_MAX = 6;
const DEFAULT_MAX_ROWS = 50;
const DEFAULT_MAX_COLUMNS = 12;

export type TableSizePickerProps = {
  anchor: {left: number; top: number};
  onSelect: (rows: number, columns: number) => void;
  onClose: () => void;
  /** Largest rows/columns offered by the quick grid. Defaults to 6. */
  max?: number;
  /** Bounds for the custom size inputs. */
  maxRows?: number;
  maxColumns?: number;
};

/**
 * A small keyboard-operable grid for choosing a table's dimensions. Arrow keys
 * move the highlighted size, Enter inserts it, Escape closes. The pointer can
 * hover and click instead.
 */
export function TableSizePicker({
  anchor,
  onSelect,
  onClose,
  max = DEFAULT_MAX,
  maxRows = DEFAULT_MAX_ROWS,
  maxColumns = DEFAULT_MAX_COLUMNS,
}: TableSizePickerProps): JSX.Element {
  const [size, setSize] = useState({columns: 3, rows: 3});
  const [customRows, setCustomRows] = useState('3');
  const [customColumns, setCustomColumns] = useState('3');
  const [position, setPosition] = useState({left: anchor.left, top: anchor.top});
  const cardRef = useRef<HTMLDivElement>(null);
  const cells = Array.from({length: max}, (_, row) =>
    Array.from({length: max}, (_, column) => ({column: column + 1, row: row + 1})),
  );

  useLayoutEffect(() => {
    const element = cardRef.current;
    if (element === null) {
      return;
    }
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, anchor.left),
      Math.max(VIEWPORT_MARGIN, window.innerWidth - VIEWPORT_MARGIN - width),
    );
    const top = Math.min(
      Math.max(VIEWPORT_MARGIN, anchor.top),
      Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - height),
    );
    setPosition({left, top});
  }, [anchor.left, anchor.top]);

  useEffect(() => {
    cardRef.current?.focus();
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) {
        return;
      }
      onClose();
    };
    document.addEventListener('mousedown', onPointerDown, true);
    return () => document.removeEventListener('mousedown', onPointerDown, true);
  }, [onClose]);

  const clamp = (value: number) => Math.min(max, Math.max(1, value));

  const customSize = () => {
    const rows = Number.parseInt(customRows, 10);
    const columns = Number.parseInt(customColumns, 10);
    if (
      !Number.isFinite(rows) ||
      !Number.isFinite(columns) ||
      rows < 1 ||
      columns < 1 ||
      rows > maxRows ||
      columns > maxColumns
    ) {
      return null;
    }
    return {columns, rows};
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      event.target instanceof HTMLInputElement &&
      event.key !== 'Enter' &&
      event.key !== 'Escape'
    ) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      onSelect(size.rows, size.columns);
      return;
    }
    const delta: Record<string, {rows: number; columns: number}> = {
      ArrowDown: {columns: 0, rows: 1},
      ArrowLeft: {columns: -1, rows: 0},
      ArrowRight: {columns: 1, rows: 0},
      ArrowUp: {columns: 0, rows: -1},
    };
    const move = delta[event.key];
    if (move !== undefined) {
      event.preventDefault();
      setSize((current) => ({
        columns: clamp(current.columns + move.columns),
        rows: clamp(current.rows + move.rows),
      }));
    }
  };

  return (
    <div
      aria-label="Table size"
      className="lce-table-size"
      onKeyDown={onKeyDown}
      ref={cardRef}
      role="dialog"
      style={{left: `${position.left}px`, top: `${position.top}px`}}
      tabIndex={0}
    >
      <div className="lce-table-size-label">
        {size.rows} × {size.columns}
      </div>
      <div className="lce-table-size-grid" role="grid">
        {cells.map((row) => (
          <div className="lce-table-size-row" key={row[0]?.row} role="row">
            {row.map((cell) => {
              const active =
                cell.row <= size.rows && cell.column <= size.columns;
              return (
                <button
                  aria-label={`${cell.row} by ${cell.column}`}
                  aria-selected={active}
                  className={`lce-table-size-cell${
                    active ? ' lce-table-size-cell--active' : ''
                  }`}
                  key={`${cell.row}:${cell.column}`}
                  onClick={() => onSelect(cell.row, cell.column)}
                  onMouseEnter={() =>
                    setSize({columns: cell.column, rows: cell.row})
                  }
                  role="gridcell"
                  tabIndex={-1}
                  type="button"
                />
              );
            })}
          </div>
        ))}
      </div>
      <div className="lce-table-size-custom">
        <label>
          Rows
          <input
            aria-label="Rows"
            max={maxRows}
            min={1}
            onChange={(event) => setCustomRows(event.target.value)}
            type="number"
            value={customRows}
          />
        </label>
        <span aria-hidden="true">×</span>
        <label>
          Cols
          <input
            aria-label="Columns"
            max={maxColumns}
            min={1}
            onChange={(event) => setCustomColumns(event.target.value)}
            type="number"
            value={customColumns}
          />
        </label>
        <button
          className="lce-table-size-insert"
          disabled={customSize() === null}
          onClick={() => {
            const next = customSize();
            if (next !== null) {
              onSelect(next.rows, next.columns);
            }
          }}
          type="button"
        >
          Insert
        </button>
      </div>
      <div className="lce-table-size-hint">Enter to insert · Esc to cancel</div>
    </div>
  );
}
