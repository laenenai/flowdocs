import {useEffect, useId, useRef, type KeyboardEvent, type ReactNode} from 'react';

type PublishDialogProps = {
  /** True while the publish request is in flight: actions lock and Escape is ignored. */
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  children?: ReactNode;
};

const FOCUSABLE = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * The publish confirmation dialog. Deliberately not a portal: the package
 * builds without `react-dom`, so the dialog renders as a fixed-position
 * region inside the component with `role="dialog"` + `aria-modal="true"`,
 * a Tab trap across its focusable actions, and an Escape cancel that is
 * ignored while a publish is in flight.
 */
export function PublishDialog({busy, onCancel, onConfirm, children}: PublishDialogProps) {
  const confirmRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // The confirm action is where the decision lives, so it gets focus first.
  // Once publication locks both actions, the container keeps focus inside the
  // modal until the request settles and the actions become available again.
  useEffect(() => {
    if (busy) {
      dialogRef.current?.focus();
    } else {
      confirmRef.current?.focus();
    }
  }, [busy]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      if (!busy) {
        event.preventDefault();
        onCancel();
      }
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (busy) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (focusables.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="fta-backdrop">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="fta-dialog"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <h2 id={titleId} className="fta-dialog-title">
          Publish template
        </h2>
        <div className="fta-dialog-body">{children}</div>
        <div className="fta-dialog-actions">
          <button type="button" className="fta-button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="fta-button fta-button-primary"
            onClick={onConfirm}
            disabled={busy}
          >
            Confirm publish
          </button>
        </div>
      </div>
    </div>
  );
}
