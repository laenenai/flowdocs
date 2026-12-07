import type {JSX} from 'react';
import {useEffect, useRef} from 'react';

import './typeahead.css';

export type TypeaheadMenuItem = {
  id: string;
  label: string;
  /** Secondary text on the right, for example a shortcut. */
  hint?: string;
  /** Secondary line under the label, for example a team. */
  detail?: string;
};

export type TypeaheadMenuProps = {
  items: TypeaheadMenuItem[];
  selectedIndex: number | null;
  onSelect: (index: number) => void;
  onHighlight: (index: number) => void;
  /** Accessible name for the listbox. */
  label?: string;
  emptyLabel?: string;
  loading?: boolean;
  /**
   * Registers the rendered option element so the typeahead plugin can scroll
   * the highlighted row into view.
   */
  itemRef?: (
    index: number,
    element: HTMLElement | null,
  ) => void;
};

/**
 * The visual half of a typeahead menu. It is deliberately dumb: the Lexical
 * typeahead plugin owns keyboard navigation, the query, and option refs, while
 * this component owns roles, selection state, and the empty/loading rows.
 */
export function TypeaheadMenu({
  items,
  selectedIndex,
  onSelect,
  onHighlight,
  label = 'Suggestions',
  emptyLabel = 'No matches',
  loading = false,
  itemRef,
}: TypeaheadMenuProps): JSX.Element {
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (selectedIndex === null) {
      return;
    }
    const selected = listRef.current?.querySelector<HTMLElement>(
      `[data-index="${selectedIndex}"]`,
    );
    if (typeof selected?.scrollIntoView === 'function') {
      selected.scrollIntoView({block: 'nearest'});
    }
  }, [selectedIndex]);

  return (
    <div
      aria-label={label}
      className="lce-typeahead"
      ref={listRef}
      role="listbox"
    >
      {loading && items.length === 0 ? (
        <div className="lce-typeahead-status" role="status">
          Searching…
        </div>
      ) : null}
      {!loading && items.length === 0 ? (
        <div className="lce-typeahead-status">{emptyLabel}</div>
      ) : null}
      {items.map((item, index) => (
        <div
          aria-selected={index === selectedIndex}
          className={`lce-typeahead-option${
            index === selectedIndex ? ' lce-typeahead-option--selected' : ''
          }`}
          data-index={index}
          key={item.id}
          onClick={() => onSelect(index)}
          onMouseDown={(event) => {
            // Keep the caret in the editor while the menu is clicked.
            event.preventDefault();
          }}
          onMouseEnter={() => onHighlight(index)}
          ref={(element) => itemRef?.(index, element)}
          role="option"
          tabIndex={-1}
        >
          <span className="lce-typeahead-label">{item.label}</span>
          {item.detail !== undefined ? (
            <span className="lce-typeahead-detail">{item.detail}</span>
          ) : null}
          {item.hint !== undefined ? (
            <span className="lce-typeahead-hint">{item.hint}</span>
          ) : null}
        </div>
      ))}
    </div>
  );
}
