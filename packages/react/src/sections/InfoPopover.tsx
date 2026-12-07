import {useEffect, useId, useRef, useState} from 'react';

export type InfoPopoverProps = {
  /** The block or section label; included in the trigger's accessible name. */
  label: string;
  /** Plain text guidance. Rendered as text, never as HTML. */
  instructions: string;
  /** Optional extra class on the wrapper, for host layout. */
  className?: string;
  /** The visible trigger glyph. The accessible name is always derived. */
  buttonText?: string;
};

/**
 * A keyboard-first information control for block and section instructions.
 * The trigger advertises `aria-expanded`/`aria-controls`; Escape closes the
 * popover and returns focus to the trigger, and a click outside closes it.
 * It deliberately uses no dependency, no hover-only state and no HTML
 * injection, because instructions are untrusted template text.
 */
export function InfoPopover({
  label,
  instructions,
  className,
  buttonText = 'i',
}: InfoPopoverProps) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const regionId = useId();
  const text = instructions.trim();
  const hasInstructions = text !== '';

  useEffect(() => {
    if (!open) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node) {
        if (
          buttonRef.current?.contains(target) ||
          regionRef.current?.contains(target)
        ) {
          return;
        }
      }
      setOpen(false);
    };

    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) {
      regionRef.current?.focus();
    }
  }, [open]);

  if (!hasInstructions) {
    return null;
  }

  function close() {
    setOpen(false);
    buttonRef.current?.focus();
  }

  return (
    <span className={`lce-info${className ? ` ${className}` : ''}`}>
      <button
        ref={buttonRef}
        type="button"
        className="lce-info-button"
        aria-expanded={open}
        aria-controls={regionId}
        aria-label={`About ${label}`}
        title={`About ${label}`}
        onClick={() => setOpen((expanded) => !expanded)}
      >
        {buttonText}
      </button>
      <div
        ref={regionRef}
        id={regionId}
        className="lce-info-popover"
        role="region"
        aria-label={`${label} instructions`}
        tabIndex={-1}
        hidden={!open}
      >
        <p className="lce-info-text">{text}</p>
        <button
          type="button"
          className="lce-info-close"
          onClick={close}
          aria-label="Close instructions"
        >
          Close
        </button>
      </div>
    </span>
  );
}
