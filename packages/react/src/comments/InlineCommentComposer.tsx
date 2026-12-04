import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {createPortal} from 'react-dom';
import {initials} from './CommentsPanel';
import type {CommentAuthor} from './types';
import './inline-comment-composer.css';

/** Gap between the selection rectangle and the composer card. */
const COMPOSER_OFFSET = 10;
/** Smallest distance kept between the composer and the viewport edges. */
const VIEWPORT_MARGIN = 12;

/**
 * Viewport-relative rectangle of the text being commented on, captured when
 * the comment is started. `position: fixed` uses the same coordinate space.
 */
export type InlineCommentAnchor = {
  top: number;
  left: number;
  width: number;
  height: number;
};

export type InlineCommentComposerProps = {
  /** Viewport rectangle of the commented selection. */
  anchor: InlineCommentAnchor;
  author: CommentAuthor;
  /** Optional error surfaced by the host, e.g. a failed pending submit. */
  error?: string | null;
  onCancel: () => void;
  onSubmit: (body: string) => Promise<void>;
  /** Quoted text shown as a preview above the textarea. */
  quote: string;
};

/**
 * A comment composer that floats next to the commented selection instead of
 * living in the sidebar panel. Rendered in a portal on <body> so it can
 * overlay the page with `position: fixed`. The card keeps its draft when a
 * submit fails and only clears the mark when the host cancels.
 */
export function InlineCommentComposer({
  anchor,
  author,
  error,
  onCancel,
  onSubmit,
  quote,
}: InlineCommentComposerProps): JSX.Element {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  // First paint guesses below the selection; the layout effect below
  // measures the real card and clamps before anything becomes visible.
  const [position, setPosition] = useState({
    left: anchor.left,
    top: anchor.top + anchor.height + COMPOSER_OFFSET,
  });

  useLayoutEffect(() => {
    const element = cardRef.current;
    if (element === null) {
      return;
    }
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - VIEWPORT_MARGIN - width,
    );
    const belowTop = anchor.top + anchor.height + COMPOSER_OFFSET;
    // Keep the card on screen: prefer below the selection, flip above it,
    // and as a last resort clamp to the viewport bottom.
    let top = belowTop;
    if (belowTop + height > window.innerHeight - VIEWPORT_MARGIN) {
      const aboveTop = anchor.top - height - COMPOSER_OFFSET;
      top =
        aboveTop >= VIEWPORT_MARGIN
          ? aboveTop
          : Math.max(
              VIEWPORT_MARGIN,
              window.innerHeight - VIEWPORT_MARGIN - height,
            );
    }
    // Clamp both axes so the whole card stays inside the viewport even when
    // the selection is partially off-screen.
    setPosition({
      left: Math.min(Math.max(anchor.left, VIEWPORT_MARGIN), maxLeft),
      top: Math.min(
        Math.max(top, VIEWPORT_MARGIN),
        Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - height),
      ),
    });
  }, [anchor]);

  // Escape must cancel even when focus is on the card padding or has moved
  // back into the editor while the composer is still open.
  useEffect(() => {
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault();
        onCancel();
      }
    };
    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [busy, onCancel]);

  const submit = async () => {
    const trimmed = body.trim();
    if (!trimmed || busy) {
      return;
    }
    setBusy(true);
    setSubmitError(null);
    try {
      await onSubmit(trimmed);
      // On success the host clears the pending comment and this card
      // unmounts; the draft is intentionally kept so a failure can retry.
    } catch (cause) {
      setSubmitError(
        cause instanceof Error ? cause.message : 'Could not add the comment.',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void submit();
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };

  const failure = submitError ?? error ?? null;

  return createPortal(
    <div
      aria-label="New comment"
      className="lce-inline-comment"
      role="dialog"
      style={{left: `${position.left}px`, top: `${position.top}px`}}
    >
      <form
        className="lce-inline-comment-form"
        onKeyDown={handleKeyDown}
        onSubmit={handleSubmit}
      >
        <blockquote className="lce-inline-comment-quote">“{quote}”</blockquote>
        <div className="lce-inline-comment-author">
          <span
            aria-hidden="true"
            className="lce-inline-comment-avatar"
            style={{backgroundColor: author.color ?? '#64748b'}}
          >
            {initials(author.name)}
          </span>
          <strong>{author.name}</strong>
        </div>
        <textarea
          aria-label="Comment body"
          autoFocus
          className="lce-inline-comment-textarea"
          maxLength={5000}
          onChange={(event) => setBody(event.target.value)}
          placeholder="Write a comment…"
          rows={3}
          value={body}
        />
        {failure ? (
          <p className="lce-inline-comment-error" role="alert">
            {failure}
          </p>
        ) : null}
        <div className="lce-inline-comment-actions">
          <button
            className="lce-inline-comment-button"
            disabled={busy || body.trim().length === 0}
            type="submit"
          >
            {busy ? 'Adding…' : 'Add comment'}
          </button>
          <button
            className="lce-inline-comment-cancel"
            disabled={busy}
            onClick={onCancel}
            type="button"
          >
            Cancel
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
