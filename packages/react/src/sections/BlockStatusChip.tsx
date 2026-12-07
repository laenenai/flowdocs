import {useEffect, useId, useRef, useState} from 'react';

import {
  blockStatus,
  blockStatusLabel,
  popoverPlacement,
  type BlockStatus,
} from './policy';

export type BlockStatusNote = {
  id: string;
  author: string;
  body: string;
};

export type BlockStatusChipProps = {
  /** The block label; included in the trigger's accessible name. */
  label: string;
  /** Plain template guidance, rendered as text. */
  instructions: string | null;
  /** Open notes anchored to the block. */
  notes: BlockStatusNote[];
  canMoveUp: boolean;
  canMoveDown: boolean;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onOpenNote: (threadId: string) => void;
};

function chipStatus(
  instructions: string | null,
  notes: number,
): BlockStatus {
  return blockStatus(
    {blockId: '', instructions, label: '', locked: false},
    notes,
  );
}

/**
 * One quiet control per block for the two things a writer needs beside the
 * text: the template's instructions and where the open notes are. The count is
 * visible at rest; one click opens both, and the move actions give keyboard
 * users the reordering the drag handle offers pointer users.
 */
export function BlockStatusChip({
  label,
  instructions,
  notes,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onOpenNote,
}: BlockStatusChipProps) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<'below' | 'above'>('below');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const regionId = useId();
  const status = chipStatus(instructions, notes.length);
  const text = instructions?.trim() ?? '';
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

  if (status === 'none') {
    return null;
  }

  const close = () => setOpen(false);

  return (
    <span className="lce-block-status">
      <button
        ref={buttonRef}
        type="button"
        className="lce-block-status-trigger"
        aria-expanded={open}
        aria-controls={regionId}
        aria-label={blockStatusLabel({
          label,
          openNotes: notes.length,
          status,
        })}
        title={blockStatusLabel({label, openNotes: notes.length, status})}
        onClick={() => {
          if (!open) {
            const rect = buttonRef.current?.getBoundingClientRect();
            if (rect !== undefined) {
              setPlacement(
                popoverPlacement({
                  triggerBottom: rect.bottom,
                  viewportHeight: window.innerHeight,
                }),
              );
            }
          }
          setOpen((expanded) => !expanded);
        }}
      >
        {hasInstructions ? (
          <span className="lce-block-status-icon" aria-hidden="true">
            i
          </span>
        ) : null}
        {notes.length > 0 ? (
          <span className="lce-block-status-count" aria-hidden="true">
            {notes.length}
          </span>
        ) : null}
      </button>
      <div
        ref={regionRef}
        id={regionId}
        className={`lce-block-status-popover${
          placement === 'above' ? ' lce-block-status-popover--above' : ''
        }`}
        role="dialog"
        aria-label={`${label} status`}
        tabIndex={-1}
        hidden={!open}
      >
        {hasInstructions ? (
          <>
            <h4 className="lce-block-status-title">{label}</h4>
            <p className="lce-block-status-instructions">{text}</p>
          </>
        ) : null}

        {notes.length > 0 ? (
          <>
            <p className="lce-block-status-heading">
              Open notes · {notes.length}
            </p>
            <ul className="lce-block-status-notes">
              {notes.map((note) => (
                <li key={note.id}>
                  <button
                    type="button"
                    className="lce-block-status-note"
                    onClick={() => {
                      onOpenNote(note.id);
                      close();
                    }}
                  >
                    <strong>{note.author}</strong>
                    <span>{note.body}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        ) : null}

        <div className="lce-block-status-actions">
          <button
            type="button"
            className="lce-block-status-action"
            disabled={!canMoveUp}
            onClick={() => {
              onMoveUp();
              close();
            }}
          >
            Move up
          </button>
          <button
            type="button"
            className="lce-block-status-action"
            disabled={!canMoveDown}
            onClick={() => {
              onMoveDown();
              close();
            }}
          >
            Move down
          </button>
          <button
            type="button"
            className="lce-block-status-close"
            onClick={() => {
              close();
              buttonRef.current?.focus();
            }}
          >
            Close
          </button>
        </div>
      </div>
    </span>
  );
}
