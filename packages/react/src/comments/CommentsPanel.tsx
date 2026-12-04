import {useState, type FormEvent, type JSX} from 'react';
import type {UseCommentsResult} from './useComments';
import type {CommentAuthor, CommentThread} from './types';

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return '?';
  }
  if (parts.length === 1) {
    return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  }
  return `${Array.from(parts[0])[0] ?? ''}${
    Array.from(parts[parts.length - 1])[0] ?? ''
  }`.toUpperCase();
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

type ReplyFormProps = {
  onSubmit: (body: string) => Promise<void>;
};

function ReplyForm({onSubmit}: ReplyFormProps): JSX.Element {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = body.trim();
    if (!trimmed || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      setBody('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not reply.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="lce-comment-reply-form" onSubmit={submit}>
      <input
        aria-label="Reply to comment"
        className="lce-comment-input"
        onChange={(event) => setBody(event.target.value)}
        placeholder="Reply…"
        value={body}
      />
      <button
        className="lce-comment-button"
        disabled={busy || body.trim().length === 0}
        type="submit"
      >
        {busy ? '…' : 'Reply'}
      </button>
      {error ? <p className="lce-comment-error">{error}</p> : null}
    </form>
  );
}

type ThreadCardProps = {
  index: number;
  thread: CommentThread;
  canComment: boolean;
  onFocus: () => void;
  onHover: () => void;
  onHoverEnd: () => void;
  onReply: (body: string) => Promise<void>;
  onResolve: () => Promise<void>;
  onDelete: () => Promise<void>;
};

function ThreadCard({
  index,
  thread,
  canComment,
  onFocus,
  onHover,
  onHoverEnd,
  onReply,
  onResolve,
  onDelete,
}: ThreadCardProps): JSX.Element {
  const [busy, setBusy] = useState<'resolve' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async (kind: 'resolve' | 'delete', action: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Action failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <article
      className={`lce-comment-card${
        thread.resolved ? ' lce-comment-card--resolved' : ''
      }`}
      data-thread-id={thread.id}
      tabIndex={-1}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          onHoverEnd();
        }
      }}
      onFocusCapture={onHover}
      onPointerEnter={onHover}
      onPointerLeave={onHoverEnd}
    >
      <button
        aria-label={`Show comment ${index} in the document`}
        className={`lce-comment-quote${
          thread.anchor?.kind === 'image' ? ' lce-comment-quote--image' : ''
        }`}
        onClick={() => {
          onHover();
          onFocus();
        }}
        title="Show this comment's anchor in the document"
        type="button"
      >
        <span className="lce-comment-index">#{index}</span>
        {thread.anchor?.kind === 'image' ? (
          <>
            <span className="lce-comment-image-badge">Image</span>
            <span className="lce-comment-image-quote">
              {thread.quote.trim() || 'Image annotation'}
            </span>
          </>
        ) : (
          <>“{thread.quote}”</>
        )}
      </button>

      <div className="lce-comment-main">
        <div className="lce-comment-author">
          <span
            aria-hidden="true"
            className="lce-comment-avatar"
            style={{backgroundColor: thread.author.color ?? '#64748b'}}
          >
            {initials(thread.author.name)}
          </span>
          <span>
            <strong>{thread.author.name}</strong>
            <span className="lce-comment-time">
              {formatDate(thread.createdAt)}
            </span>
          </span>
        </div>
        <p className="lce-comment-body">{thread.body}</p>

        {thread.replies.length > 0 ? (
          <div className="lce-comment-replies">
            {thread.replies.map((reply) => (
              <div className="lce-comment-reply" key={reply.id}>
                <div className="lce-comment-author">
                  <span
                    aria-hidden="true"
                    className="lce-comment-avatar lce-comment-avatar--small"
                    style={{backgroundColor: reply.author.color ?? '#64748b'}}
                  >
                    {initials(reply.author.name)}
                  </span>
                  <strong>{reply.author.name}</strong>
                  <span className="lce-comment-time">
                    {formatDate(reply.createdAt)}
                  </span>
                </div>
                <p className="lce-comment-body">{reply.body}</p>
              </div>
            ))}
          </div>
        ) : null}

        {canComment ? <ReplyForm onSubmit={onReply} /> : null}

        {error ? <p className="lce-comment-error">{error}</p> : null}

        <div className="lce-comment-actions lce-comment-actions--anchor">
          <button className="lce-comment-link" onClick={onFocus} type="button">
            {thread.anchor?.kind === 'image'
              ? 'Show image annotation'
              : 'Show in document'}{' '}
            <span aria-hidden="true">↗</span>
          </button>
        </div>

        {canComment ? (
          <div className="lce-comment-actions">
            <button
              className="lce-comment-link"
              disabled={busy !== null}
              onClick={() => void run('resolve', onResolve)}
              type="button"
            >
              {busy === 'resolve'
                ? 'Saving…'
                : thread.resolved
                  ? 'Reopen'
                  : 'Resolve'}
            </button>
            <button
              className="lce-comment-link lce-comment-link--danger"
              disabled={busy !== null}
              onClick={() => {
                if (
                  window.confirm(
                    'Delete this comment thread? The highlight will be removed too.',
                  )
                ) {
                  void run('delete', onDelete);
                }
              }}
              type="button"
            >
              {busy === 'delete' ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

export type CommentsPanelProps = {
  author: CommentAuthor;
  canComment?: boolean;
  comments: UseCommentsResult;
  draftOpen?: boolean;
  pending: {id: string; quote: string} | null;
  onCancelPending: () => void;
  onClose: () => void;
  onDeleteThread: (threadId: string) => Promise<void>;
  onFocusThread: (threadId: string) => void;
  onHoverThread?: (threadId: string | null) => void;
  onResolveThread: (threadId: string, resolved: boolean) => Promise<void>;
  onSubmitPending: (body: string) => Promise<void>;
};

export function CommentsPanel({
  author,
  canComment = true,
  comments,
  draftOpen = false,
  pending,
  onCancelPending,
  onClose,
  onDeleteThread,
  onFocusThread,
  onHoverThread,
  onResolveThread,
  onSubmitPending,
}: CommentsPanelProps): JSX.Element {
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const submitPending = async (event: FormEvent) => {
    event.preventDefault();
    if (!canComment) {
      return;
    }
    const body = draft.trim();
    if (!body || submitting) {
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onSubmitPending(body);
      setDraft('');
    } catch (cause) {
      setSubmitError(
        cause instanceof Error ? cause.message : 'Could not add the comment.',
      );
    } finally {
      setSubmitting(false);
    }
  };

  const unresolved = comments.threads.filter((thread) => !thread.resolved).length;

  return (
    <aside aria-label="Comments" className="lce-comments">
      <header className="lce-comments-header">
        <div>
          <h2>Comments</h2>
          <span>
            {unresolved} open · {comments.threads.length} total
          </span>
        </div>
        <div className="lce-comments-header-actions">
          <button
            aria-label="Refresh comments"
            className="lce-comment-icon-button"
            onClick={comments.refresh}
            title="Refresh comments"
            type="button"
          >
            ↻
          </button>
          <button
            aria-label="Close comments"
            className="lce-comment-icon-button"
            onClick={onClose}
            title="Close comments"
            type="button"
          >
            ×
          </button>
        </div>
      </header>

      {comments.error ? (
        <p className="lce-comment-error" role="alert">
          Could not load comments: {comments.error.message}
        </p>
      ) : null}

      {canComment && pending ? (
        <form className="lce-comment-composer" onSubmit={submitPending}>
          <blockquote>“{pending.quote}”</blockquote>
          <div className="lce-comment-author">
            <span
              aria-hidden="true"
              className="lce-comment-avatar"
              style={{backgroundColor: author.color ?? '#64748b'}}
            >
              {initials(author.name)}
            </span>
            <strong>{author.name}</strong>
          </div>
          <textarea
            aria-label="Comment body"
            autoFocus
            className="lce-comment-textarea"
            maxLength={5000}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="Write a comment…"
            rows={3}
            value={draft}
          />
          {submitError ? <p className="lce-comment-error">{submitError}</p> : null}
          <div className="lce-comment-actions">
            <button
              className="lce-comment-button"
              disabled={submitting || draft.trim().length === 0}
              type="submit"
            >
              {submitting ? 'Adding…' : 'Add comment'}
            </button>
            <button
              className="lce-comment-link"
              onClick={() => {
                setDraft('');
                setSubmitError(null);
                onCancelPending();
              }}
              type="button"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      <div className="lce-comments-list">
        {comments.loading && comments.threads.length === 0 ? (
          <p className="lce-comments-empty">Loading comments…</p>
        ) : null}
        {!comments.loading && comments.threads.length === 0 && !pending ? (
          <p className="lce-comments-empty">
            {canComment
              ? draftOpen
                ? 'Finish your comment in the editor.'
                : 'Select text and choose “Add comment” to start a thread.'
              : 'No comments yet.'}
          </p>
        ) : null}
        {comments.threads.map((thread, index) => (
          <ThreadCard
            canComment={canComment}
            index={index + 1}
            key={thread.id}
            onDelete={() => onDeleteThread(thread.id)}
            onFocus={() => onFocusThread(thread.id)}
            onHover={() => onHoverThread?.(thread.id)}
            onHoverEnd={() => onHoverThread?.(null)}
            onReply={(body) =>
              comments
                .reply(thread.id, {author, body})
                .then(() => undefined)
            }
            onResolve={() =>
              onResolveThread(thread.id, !thread.resolved)
            }
            thread={thread}
          />
        ))}
      </div>
    </aside>
  );
}
