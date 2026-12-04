import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {createPortal} from 'react-dom';
import type {HostAnchorPayload} from '@lexical-collab/react';
import {
  ANCHOR_TYPES,
  type DemoAnchorType,
} from './demoAnchors';

export type AnchorPickerProps = {
  /** The display style requested by the toolbar action that opened the picker. */
  defaultDisplay: 'inline' | 'block';
  onSelect: (payload: HostAnchorPayload) => void;
  onCancel: () => void;
  /** Text selected when the floating toolbar opened the picker. */
  selectedText?: string;
};

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
}

/**
 * Host-owned anchor picker. It returns only the generic payload the editor is
 * allowed to store; the host backend response (title/subtitle/href/icon) is
 * fetched later by `DemoAnchor`.
 */
export function AnchorPicker({
  defaultDisplay,
  onSelect,
  onCancel,
  selectedText,
}: AnchorPickerProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const [anchorType, setAnchorType] = useState<DemoAnchorType>(
    ANCHOR_TYPES[0].type,
  );
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [display, setDisplay] = useState<'inline' | 'block'>(defaultDisplay);

  const definition =
    ANCHOR_TYPES.find((candidate) => candidate.type === anchorType) ??
    ANCHOR_TYPES[0];
  const selectedItem =
    definition.items.find((item) => item.id === selectedRef) ?? null;

  // Lock background scrolling and move focus into the dialog on open. Restore
  // both when the picker closes so the editor keeps its previous focus ring.
  useEffect(() => {
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const dialog = dialogRef.current;
    if (dialog !== null) {
      const [first] = focusableElements(dialog);
      (first ?? dialog).focus();
    }

    return () => {
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  // Escape cancels and Tab is trapped inside the dialog.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }

      const dialog = dialogRef.current;
      if (dialog === null) {
        return;
      }
      const focusable = focusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && dialog.contains(active);

      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onCancel]);

  function chooseType(type: DemoAnchorType) {
    setAnchorType(type);
    setSelectedRef(null);
  }

  function insert() {
    if (selectedItem === null) {
      return;
    }
    onSelect({
      anchorType,
      ref: selectedItem.id,
      label: (selectedText?.trim() || selectedItem.title).slice(0, 300),
      display,
    });
  }

  const handleBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      onCancel();
    }
  };

  return createPortal(
    <div className="anchor-picker-backdrop" onMouseDown={handleBackdrop}>
      <div
        aria-labelledby={headingId}
        aria-modal="true"
        className="anchor-picker"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <header className="anchor-picker-header">
          <div>
            <h2 id={headingId}>Insert anchor</h2>
            <p>
              Pick a record from the demo backend. The document stores only its
              type, label, and opaque ref.
            </p>
            {selectedText ? (
              <p className="anchor-picker-selection">
                Selected text: <strong>{selectedText}</strong>
              </p>
            ) : null}
          </div>
          <button
            aria-label="Close anchor picker"
            className="anchor-picker-close"
            onClick={onCancel}
            type="button"
          >
            ×
          </button>
        </header>

        <div className="anchor-picker-body">
          <fieldset className="anchor-picker-section">
            <legend>Type</legend>
            <div className="anchor-picker-types">
              {ANCHOR_TYPES.map((candidate) => (
                <button
                  aria-pressed={candidate.type === anchorType}
                  className={`anchor-picker-type${
                    candidate.type === anchorType ? ' is-selected' : ''
                  }`}
                  key={candidate.type}
                  onClick={() => chooseType(candidate.type)}
                  type="button"
                >
                  <span aria-hidden="true" className="anchor-picker-type-icon">
                    {candidate.icon}
                  </span>
                  <span>{candidate.label}</span>
                </button>
              ))}
            </div>
          </fieldset>

          <fieldset className="anchor-picker-section">
            <legend>{definition.label}</legend>
            <div
              aria-label={`${definition.label} records`}
              className="anchor-picker-items"
              role="radiogroup"
            >
              {definition.items.map((item) => (
                <label
                  className={`anchor-picker-item${
                    item.id === selectedRef ? ' is-selected' : ''
                  }`}
                  key={item.id}
                >
                  <input
                    checked={item.id === selectedRef}
                    name="anchor-item"
                    onChange={() => setSelectedRef(item.id)}
                    type="radio"
                    value={item.id}
                  />
                  <span aria-hidden="true" className="anchor-picker-item-icon">
                    {item.icon}
                  </span>
                  <span className="anchor-picker-item-copy">
                    <span className="anchor-picker-item-title">
                      {item.title}
                    </span>
                    <span className="anchor-picker-item-subtitle">
                      {item.subtitle}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          <fieldset className="anchor-picker-section">
            <legend>Display</legend>
            <div className="anchor-picker-display">
              <label
                className={`anchor-picker-display-option${
                  display === 'inline' ? ' is-selected' : ''
                }`}
              >
                <input
                  checked={display === 'inline'}
                  name="anchor-display"
                  onChange={() => setDisplay('inline')}
                  type="radio"
                  value="inline"
                />
                <span>
                  <strong>Inline</strong>
                  <span>Fits inside a sentence</span>
                </span>
              </label>
              <label
                className={`anchor-picker-display-option${
                  display === 'block' ? ' is-selected' : ''
                }`}
              >
                <input
                  checked={display === 'block'}
                  name="anchor-display"
                  onChange={() => setDisplay('block')}
                  type="radio"
                  value="block"
                />
                <span>
                  <strong>Block</strong>
                  <span>Full-width card</span>
                </span>
              </label>
            </div>
          </fieldset>
        </div>

        <footer className="anchor-picker-footer">
          <button className="button" onClick={onCancel} type="button">
            Cancel
          </button>
          <button
            className="button button-primary"
            disabled={selectedItem === null}
            onClick={insert}
            type="button"
          >
            Insert anchor
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
