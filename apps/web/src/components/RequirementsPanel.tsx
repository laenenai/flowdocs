import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from 'react';
import {InfoPopover} from 'flowdoc';
import {
  acceptDocument,
  approveBlock,
  getErrorMessage,
  reopenDocument,
  restoreBlock,
  returnDocument,
  setBlockLock,
  setCommentBlocking,
  submitDocument,
  type RequirementsProjection,
} from '../api';
import {
  approvalProgress,
  blockOpenHref,
  blockStatusLabel,
  blockStatusTone,
  canUnlock,
  checkStatusLabel,
  checkStatusTone,
  commentBlockingControl,
  describeReviewError,
  formatDigest,
  hasAction,
  lockLabel,
  policyReasonLabel,
  primaryAction,
  reasonRequired,
  requirementBlockInstructions,
  requirementBlockLabel,
  requirementStatusHint,
  requirementStatusLabel,
  requirementStatusTone,
  reviewActionLabel,
  reviewTimestampLabel,
  sectionBlockGroups,
  sectionStatusTone,
  submissionProgress,
  templateLabel,
  visibleDocumentActions,
  type RequirementAction,
  type RequirementBlock,
  type RequirementComment,
} from '../templates';

type RequirementsPanelProps = {
  documentId: string;
  projection: RequirementsProjection | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void>;
  locale?: string;
};

type ReasonRequest =
  | {kind: 'return'}
  | {kind: 'reopen'}
  | {kind: 'request_changes' | 'unlock'; blockId: string; label: string};

const BUSY_LABELS: Partial<Record<RequirementAction, string>> = {
  submit: 'Submitting…',
  accept: 'Accepting…',
  return: 'Returning…',
  reopen: 'Reopening…',
};

function pillClass(tone: string): string {
  return `requirements-pill requirements-pill-${tone}`;
}

export function RequirementsPanel({
  documentId,
  projection,
  loading,
  error,
  onRefresh,
  locale = 'en',
}: RequirementsPanelProps) {
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reasonRequest, setReasonRequest] = useState<ReasonRequest | null>(null);
  const [reasonDraft, setReasonDraft] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);

  const alive = useRef(true);
  const actionTrigger = useRef<HTMLElement | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const reasonId = useId();
  const statusHintId = useId();

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (reasonRequest !== null) {
      reasonRef.current?.focus();
    }
  }, [reasonRequest]);

  async function handleRefresh() {
    if (busy !== null) {
      return;
    }
    actionTrigger.current = null;
    setBusy('refresh');
    setActionError(null);
    try {
      await onRefresh();
    } catch (cause) {
      if (alive.current) {
        setActionError(
          `Could not refresh the checklist. ${getErrorMessage(cause)}`,
        );
      }
    } finally {
      if (alive.current) {
        setBusy(null);
      }
    }
  }

  function retryLoad() {
    void handleRefresh();
  }

  async function perform(
    key: string,
    action: () => Promise<unknown>,
    successMessage: string,
  ): Promise<boolean> {
    if (busy !== null) {
      return false;
    }

    setBusy(key);
    setActionError(null);
    setNotice(null);

    try {
      await action();
    } catch (cause) {
      if (alive.current) {
        setActionError(describeReviewError(cause));
        setBusy(null);
      }
      return false;
    }

    try {
      await onRefresh();
    } catch (cause) {
      if (alive.current) {
        // The write already committed; close any reason form so the user does
        // not accidentally repeat the action while the refresh is retried.
        setActionError(
          `Saved, but the checklist could not be refreshed. ${getErrorMessage(
            cause,
          )}`,
        );
        setBusy(null);
      }
      return true;
    }

    if (alive.current) {
      setBusy(null);
      setNotice(successMessage);
      const trigger = actionTrigger.current;
      if (trigger !== null && trigger.isConnected) {
        trigger.focus();
      }
    }
    return true;
  }

  function closeReasonForm() {
    if (busy !== null) {
      return;
    }
    setReasonRequest(null);
    setReasonDraft('');
    setReasonError(null);
  }

  function openReasonForm(request: ReasonRequest) {
    if (busy !== null) {
      return;
    }
    setReasonDraft('');
    setReasonError(null);
    setReasonRequest(request);
  }

  function handleDocumentAction(action: RequirementAction) {
    if (projection === null) {
      return;
    }

    if (action === 'submit') {
      void perform(
        'submit',
        () => submitDocument(documentId, projection.manifestDigest),
        'Submitted for review.',
      );
      return;
    }
    if (action === 'accept') {
      const confirmed = window.confirm(
        'Accept this document? It is pinned to the current content; later edits need a fresh review.',
      );
      if (confirmed) {
        void perform(
          'accept',
          () => acceptDocument(documentId, projection.manifestDigest),
          'Document accepted.',
        );
      }
      return;
    }
    if (action === 'return') {
      openReasonForm({kind: 'return'});
      return;
    }
    if (action === 'reopen') {
      openReasonForm({kind: 'reopen'});
    }
  }

  async function submitReasonForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reasonRequest === null || projection === null) {
      return;
    }

    const reason = reasonDraft.trim();
    if (reasonRequired(reasonRequest.kind) && reason === '') {
      setReasonError('A reason is required.');
      reasonRef.current?.focus();
      return;
    }
    setReasonError(null);

    if (reasonRequest.kind === 'return') {
      const confirmed = window.confirm(
        'Return this document for changes? The author must address your reason and submit it again.',
      );
      if (!confirmed) {
        return;
      }
      const saved = await perform(
        'return',
        () => returnDocument(documentId, projection.manifestDigest, reason),
        'Returned for changes.',
      );
      if (saved) {
        closeReasonForm();
      }
      return;
    }

    if (reasonRequest.kind === 'reopen') {
      const confirmed = window.confirm(
        'Reopen this accepted document? It will leave the accepted state and need a fresh review.',
      );
      if (!confirmed) {
        return;
      }
      const saved = await perform(
        'reopen',
        () => reopenDocument(documentId, reason),
        'Document reopened.',
      );
      if (saved) {
        closeReasonForm();
      }
      return;
    }

    const block = projection.blocks.find(
      (candidate) => candidate.blockId === reasonRequest.blockId,
    );
    if (block === undefined) {
      setReasonError(
        'That block is no longer in the checklist. Refresh and try again.',
      );
      return;
    }

    if (reasonRequest.kind === 'unlock') {
      const blockLabel = requirementBlockLabel(block, locale);
      const confirmed = window.confirm(
        `Unlock “${blockLabel}”? It becomes editable for everyone and the unlock is recorded for review${
          reason === '' ? '' : ' with your reason'
        }.`,
      );
      if (!confirmed) {
        return;
      }
      const saved = await perform(
        `block:${block.blockId}:unlock`,
        () => setBlockLock(documentId, block.blockId, false, reason),
        `Unlocked “${blockLabel}”.`,
      );
      if (saved) {
        closeReasonForm();
      }
      return;
    }

    const confirmed = window.confirm(
      `Request changes on “${requirementBlockLabel(
        block,
        locale,
      )}”? The author will see your reason.`,
    );
    if (!confirmed) {
      return;
    }
    const saved = await perform(
      `block:${block.blockId}:request_changes`,
      () =>
        approveBlock(
          documentId,
          block.blockId,
          block.digest,
          'changes_requested',
          reason,
        ),
      'Changes requested for that block.',
    );
    if (saved) {
      closeReasonForm();
    }
  }

  function handleApproveBlock(block: RequirementBlock) {
    void perform(
      `block:${block.blockId}:approve`,
      () =>
        approveBlock(
          documentId,
          block.blockId,
          block.digest,
          'approved',
        ),
      `Approved “${requirementBlockLabel(block, locale)}”.`,
    );
  }

  function handleRestoreBlock(block: RequirementBlock) {
    void perform(
      `block:${block.blockId}:restore`,
      () => restoreBlock(documentId, block.blockId),
      `Restored “${requirementBlockLabel(block, locale)}”.`,
    );
  }

  function handleBlockLock(block: RequirementBlock, locked: boolean) {
    const blockLabel = requirementBlockLabel(block, locale);
    if (!locked) {
      // The reason form owns the confirmation so an optional audit reason can
      // be captured with the unlock. Re-lock stays a one-click action.
      openReasonForm({
        kind: 'unlock',
        blockId: block.blockId,
        label: blockLabel,
      });
      return;
    }

    void perform(
      `block:${block.blockId}:lock`,
      () => setBlockLock(documentId, block.blockId, true),
      `Re-locked “${blockLabel}”.`,
    );
  }

  function handleCommentBlocking(
    comment: RequirementComment,
    blocking: boolean,
  ) {
    if (
      blocking &&
      !window.confirm(
        'Mark this comment as blocking? If the document is accepted, marking a blocker reopens it.',
      )
    ) {
      return;
    }

    void perform(
      `comment:${comment.threadId}`,
      () => setCommentBlocking(documentId, comment.threadId, blocking),
      blocking
        ? 'Marked the comment as blocking.'
        : 'Cleared the comment blocker.',
    );
  }

  function handleOpenBlock(
    event: MouseEvent<HTMLAnchorElement>,
    blockId: string,
  ) {
    const target =
      Array.from(
        window.document.querySelectorAll<HTMLElement>('[data-block-id]'),
      ).find((element) => element.dataset.blockId === blockId) ?? null;
    if (target === null) {
      return;
    }
    event.preventDefault();
    target.scrollIntoView({block: 'center'});
    target.setAttribute('tabindex', '-1');
    target.focus({preventScroll: true});
    window.history.replaceState(null, '', blockOpenHref(blockId));
  }

  if (projection === null) {
    if (error === null) {
      return (
        <aside
          className="requirements-panel"
          aria-label="Document requirements"
          aria-busy={loading}
        >
          <header className="requirements-header">
            <div>
              <h2>Requirements</h2>
              <p className="muted small-text">Loading the checklist…</p>
            </div>
          </header>
        </aside>
      );
    }
    return (
      <aside className="requirements-panel" aria-label="Document requirements">
        <header className="requirements-header">
          <div>
            <h2>Requirements</h2>
            <p className="muted small-text">Could not load the checklist.</p>
          </div>
        </header>
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
        </div>
        <button
          type="button"
          className="button button-small"
          onClick={retryLoad}
          disabled={busy !== null || loading}
        >
          Try again
        </button>
      </aside>
    );
  }

  const template = projection.template;
  if (template === null) {
    return null;
  }

  const actions = visibleDocumentActions(projection.allowedActions);
  const primary = primaryAction(projection.allowedActions);
  const submission = submissionProgress(projection.summary);
  const approval = approvalProgress(projection.summary);
  const groups = sectionBlockGroups(projection, locale);
  const openComments = projection.comments.filter(
    (comment) => !comment.resolved,
  );
  const blockLabels = new Map(
    projection.blocks.map((block) => [
      block.blockId,
      requirementBlockLabel(block, locale),
    ]),
  );
  const statusTone = requirementStatusTone(projection.status);

  function renderBlock(block: RequirementBlock) {
    const blockLabel = requirementBlockLabel(block, locale);
    const instructions = requirementBlockInstructions(block, locale);
    const canApprove = hasAction(block.allowedActions, 'approve');
    const canRequestChanges = hasAction(
      block.allowedActions,
      'request_changes',
    );
    const canRestore = hasAction(block.allowedActions, 'restore');
    const canUnlockHere = canUnlock(block) && hasAction(block.allowedActions, 'unlock');
    const canRelockHere = hasAction(block.allowedActions, 'lock');
    const lockText = lockLabel(block);
    const blockBusyPrefix = `block:${block.blockId}:`;
    const busyHere =
      busy !== null && busy.startsWith(blockBusyPrefix) ? busy : null;

    return (
      <li
        className={`requirements-block requirements-block-${block.status}`}
        key={block.blockId}
      >
        <div className="requirements-block-head">
          <div className="requirements-block-title">
            <span className="requirements-block-label">{blockLabel}</span>
            {instructions !== null ? (
              <InfoPopover label={blockLabel} instructions={instructions} />
            ) : null}
            <span className="requirements-flag">
              {block.required ? 'Required' : 'Optional'}
            </span>
            {!block.tracked ? (
              <span className="requirements-flag">Not in template</span>
            ) : null}
            {lockText !== null ? (
              <span
                className={`requirements-lock requirements-lock-${
                  block.locked ? 'locked' : 'unlocked'
                }`}
              >
                {lockText}
              </span>
            ) : null}
          </div>
          <span className={pillClass(blockStatusTone(block.status))}>
            {blockStatusLabel(block.status)}
          </span>
        </div>

        {block.status === 'stale' ? (
          <p className="requirements-warning">
            This changed since it was approved. Review the latest content
            before approving.
          </p>
        ) : null}

        {block.changedSinceAcceptance && block.lastLockEvent !== null ? (
          <p className="requirements-warning" role="note">
            Changed since acceptance:{' '}
            {block.lastLockEvent.action === 'unlock'
              ? 'unlocked'
              : 're-locked'}{' '}
            by {block.lastLockEvent.actorName}
            {block.lastLockEvent.reason === null
              ? '.'
              : `: ${block.lastLockEvent.reason}`}
          </p>
        ) : null}

        {!block.present ? (
          <p className="requirements-warning">Missing from the document.</p>
        ) : null}

        {block.readonly && block.locked && !canUnlock(block) ? (
          <p className="muted small-text requirements-lock-hint">
            An authorised reviewer can unlock this protected block. Ask a
            section reviewer or an owner.
          </p>
        ) : null}

        {block.latestSignoff !== null ? (
          <p className="requirements-block-review">
            <strong>
              {block.latestSignoff.decision === 'approved'
                ? 'Approved'
                : 'Changes requested'}
            </strong>{' '}
            by {block.latestSignoff.reviewerName}{' '}
            <span className="muted small-text">
              {reviewTimestampLabel(block.latestSignoff.createdAt)}
            </span>
            {block.latestSignoff.reason !== null
              ? `: ${block.latestSignoff.reason}`
              : '.'}
          </p>
        ) : null}

        {canRestore ? (
          <div className="requirements-block-actions">
            <button
              type="button"
              className="button button-small button-primary"
              onClick={(event) => {
                actionTrigger.current = event.currentTarget;
                handleRestoreBlock(block);
              }}
              disabled={busy !== null}
              aria-label={`Restore ${blockLabel}`}
            >
              {busyHere === `${blockBusyPrefix}restore`
                ? 'Restoring…'
                : 'Restore block'}
            </button>
          </div>
        ) : null}

        <div className="requirements-block-meta">
          {block.present ? (
            <a
              className="requirements-link"
              href={blockOpenHref(block.blockId)}
              onClick={(event) => handleOpenBlock(event, block.blockId)}
              aria-label={`Open ${blockLabel} in the document`}
            >
              Open block
            </a>
          ) : null}
          {block.digest !== '' ? (
            <span className="requirements-digest" title={block.digest}>
              {formatDigest(block.digest)}
            </span>
          ) : null}
        </div>

        {canUnlockHere || canRelockHere ? (
          <div className="requirements-block-actions">
            {canUnlockHere ? (
              <button
                type="button"
                className="button button-small button-quiet"
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  handleBlockLock(block, false);
                }}
                disabled={busy !== null}
                aria-label={`Unlock ${blockLabel}`}
              >
                {busyHere === `${blockBusyPrefix}unlock`
                  ? 'Unlocking…'
                  : 'Unlock'}
              </button>
            ) : null}
            {canRelockHere ? (
              <button
                type="button"
                className="button button-small button-quiet"
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  handleBlockLock(block, true);
                }}
                disabled={busy !== null}
                aria-label={`Re-lock ${blockLabel}`}
              >
                {busyHere === `${blockBusyPrefix}lock`
                  ? 'Re-locking…'
                  : 'Re-lock'}
              </button>
            ) : null}
          </div>
        ) : null}

        {canApprove || canRequestChanges ? (
          <div className="requirements-block-actions">
            {canApprove ? (
              <button
                type="button"
                className="button button-small"
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  handleApproveBlock(block);
                }}
                disabled={busy !== null}
                aria-label={`Approve ${blockLabel}`}
              >
                {busyHere === `${blockBusyPrefix}approve`
                  ? 'Approving…'
                  : 'Approve'}
              </button>
            ) : null}
            {canRequestChanges ? (
              <button
                type="button"
                className="button button-small button-danger-quiet"
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  openReasonForm({
                    kind: 'request_changes',
                    blockId: block.blockId,
                    label: blockLabel,
                  });
                }}
                disabled={busy !== null}
                aria-label={`Request changes on ${blockLabel}`}
              >
                {busyHere === `${blockBusyPrefix}request_changes`
                  ? 'Requesting…'
                  : 'Request changes'}
              </button>
            ) : null}
          </div>
        ) : null}
      </li>
    );
  }

  return (
    <aside
      className="requirements-panel"
      aria-label="Document requirements"
      aria-busy={busy !== null || loading}
    >
      <header className="requirements-header">
        <div className="requirements-title">
          <h2>Requirements</h2>
          <p className="muted small-text">
            {templateLabel(template, locale)} · v{template.version}
          </p>
        </div>
        <button
          type="button"
          className="button button-small button-quiet"
          onClick={() => void handleRefresh()}
          disabled={busy !== null || loading}
        >
          {busy === 'refresh' || loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      {actionError !== null ? (
        <div className="banner banner-error requirements-banner" role="alert">
          <span>{actionError}</span>
          <button
            type="button"
            className="banner-dismiss"
            onClick={() => setActionError(null)}
            aria-label="Dismiss review error"
          >
            ×
          </button>
        </div>
      ) : error !== null ? (
        <div className="banner banner-error requirements-banner" role="alert">
          <span>Could not refresh the checklist. {error}</span>
        </div>
      ) : null}

      {notice !== null ? (
        <p className="requirements-notice" role="status" aria-live="polite">
          {notice}
        </p>
      ) : null}

      <div className={`requirements-status requirements-status-${statusTone}`}>
        <span
          className="requirements-status-pill"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          aria-describedby={statusHintId}
        >
          {requirementStatusLabel(projection.status)}
        </span>
        <span id={statusHintId} className="requirements-status-hint">
          {requirementStatusHint(projection.status)}
        </span>
      </div>

      {projection.reasons.length > 0 ? (
        <div
          className="requirements-reasons"
          role="note"
          aria-label="Review restrictions"
        >
          {projection.reasons.map((reason) => (
            <p key={`${reason.code}:${reason.target}:${reason.message}`}>
              {policyReasonLabel(reason)}
            </p>
          ))}
        </div>
      ) : null}

      {projection.latestStatusEvent !== null ? (
        <p className="requirements-latest-review">
          Last event: <strong>{projection.latestStatusEvent.event}</strong> by{' '}
          {projection.latestStatusEvent.actorName}{' '}
          <span className="muted small-text">
            {reviewTimestampLabel(projection.latestStatusEvent.createdAt)}
          </span>
          {projection.latestStatusEvent.reason !== null
            ? ` — ${projection.latestStatusEvent.reason}`
            : '.'}
        </p>
      ) : null}

      <section className="requirements-section" aria-label="Submission progress">
        <div className="requirements-section-head">
          <h3>Progress</h3>
          <span className="muted small-text">{submission.label}</span>
        </div>
        <div
          className={`requirements-progress-bar${
            submission.complete ? ' is-complete' : ''
          }`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={submission.percent}
          aria-label={`Submission progress: ${submission.label}`}
        >
          <span style={{width: `${submission.percent}%`}} />
        </div>
        <dl className="requirements-stats">
          <div>
            <dt>Approved</dt>
            <dd>{approval.label}</dd>
          </div>
          <div>
            <dt>Blocking comments</dt>
            <dd>{projection.summary.blockingComments}</dd>
          </div>
        </dl>
      </section>

      <section className="requirements-section" aria-label="Required blocks">
        <div className="requirements-section-head">
          <h3>Blocks</h3>
          <span className="muted small-text">
            {projection.summary.requiredApproved} of{' '}
            {projection.summary.requiredTotal} required approved
          </span>
        </div>
        {groups.map((group) => (
          <div
            className="requirements-section-group"
            key={group.key === '' ? '__ungrouped' : group.key}
          >
            {group.label !== '' ? (
              <div
                className={`requirements-group-head requirements-group-${sectionStatusTone(
                  group.status,
                )}`}
              >
                <div className="requirements-group-title">
                  <h4>{group.label}</h4>
                  <span className={pillClass(sectionStatusTone(group.status))}>
                    {group.statusLabel}
                  </span>
                  {group.instructions !== null ? (
                    <InfoPopover
                      label={group.label}
                      instructions={group.instructions}
                    />
                  ) : null}
                </div>
                <span className="muted small-text">{group.progress.label}</span>
                <div
                  className={`requirements-progress-bar requirements-progress-small${
                    group.progress.complete ? ' is-complete' : ''
                  }`}
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={group.progress.percent}
                  aria-label={`${group.label} progress: ${group.progress.label}`}
                >
                  <span style={{width: `${group.progress.percent}%`}} />
                </div>
              </div>
            ) : null}
            <ul className="requirements-block-list">
              {group.blocks.map((block) => renderBlock(block))}
            </ul>
          </div>
        ))}
      </section>

      {projection.checks.length > 0 ? (
        <section className="requirements-section" aria-label="Template checks">
          <div className="requirements-section-head">
            <h3>Checks</h3>
          </div>
          <ul className="requirements-check-list">
            {projection.checks.map((check) => (
              <li className="requirements-check" key={check.id}>
                <div className="requirements-check-head">
                  <span className={pillClass(checkStatusTone(check.status))}>
                    {checkStatusLabel(check.status)}
                  </span>
                  <span className="requirements-flag">
                    {check.severity === 'blocking' ? 'Blocking' : 'Advisory'}
                  </span>
                </div>
                <p className="requirements-check-message">{check.message}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="requirements-section" aria-label="Open comments">
        <div className="requirements-section-head">
          <h3>Open comments</h3>
          <span className="muted small-text">
            {projection.summary.blockingComments} blocking
          </span>
        </div>
        {openComments.length === 0 ? (
          <p className="muted small-text">No open comments.</p>
        ) : (
          <ul className="requirements-comment-list">
            {openComments.map((comment) => {
              const busyHere = busy === `comment:${comment.threadId}`;
              const quote =
                comment.quote !== undefined && comment.quote.trim() !== ''
                  ? comment.quote
                  : `Comment ${comment.threadId}`;
              const control = commentBlockingControl(comment);
              const commentBlockLabel =
                comment.blockId === null
                  ? 'referenced block'
                  : (blockLabels.get(comment.blockId) ?? 'referenced block');
              return (
                <li
                  className={`requirements-comment${
                    comment.blocking ? ' is-blocking' : ''
                  }`}
                  key={comment.threadId}
                >
                  <div className="requirements-comment-head">
                    <span
                      className={pillClass(
                        comment.blocking ? 'danger' : 'neutral',
                      )}
                    >
                      {comment.blocking ? 'Blocking' : 'Not blocking'}
                    </span>
                    {comment.blockId !== null ? (
                      <a
                        className="requirements-link"
                        href={blockOpenHref(comment.blockId)}
                        onClick={(event) =>
                          handleOpenBlock(event, comment.blockId ?? '')
                        }
                        aria-label={`Open ${commentBlockLabel} in the document`}
                      >
                        Open block
                      </a>
                    ) : null}
                  </div>
                  <blockquote className="requirements-quote">
                    {quote}
                  </blockquote>
                  {control !== null ? (
                    <button
                      type="button"
                      className="button button-small button-quiet"
                      onClick={() =>
                        handleCommentBlocking(comment, control === 'mark')
                      }
                      disabled={busy !== null}
                      aria-label={`${
                        control === 'clear'
                          ? 'Clear blocking on'
                          : 'Mark blocking on'
                      } ${quote}`}
                    >
                      {busyHere
                        ? 'Updating…'
                        : control === 'clear'
                          ? 'Clear blocking'
                          : 'Mark blocking'}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section
        className="requirements-section requirements-actions-section"
        aria-label="Review actions"
      >
        <div className="requirements-section-head">
          <h3>Review actions</h3>
        </div>
        {actions.length === 0 ? (
          <p className="muted small-text">
            No document actions are available to you.
          </p>
        ) : (
          <div className="requirements-actions">
            {actions.map((action) => (
              <button
                type="button"
                key={action}
                className={`button button-small${
                  action === primary ? ' button-primary' : ''
                }`}
                onClick={(event) => {
                  actionTrigger.current = event.currentTarget;
                  handleDocumentAction(action);
                }}
                disabled={busy !== null}
              >
                {busy === action
                  ? (BUSY_LABELS[action] ?? 'Working…')
                  : reviewActionLabel(action)}
              </button>
            ))}
          </div>
        )}

        {reasonRequest !== null ? (
          <form className="requirements-reason" onSubmit={submitReasonForm}>
            <label htmlFor={reasonId}>
              {reasonRequest.kind === 'return'
                ? 'Reason for returning'
                : reasonRequest.kind === 'reopen'
                  ? 'Reason for reopening'
                  : reasonRequest.kind === 'unlock'
                    ? `Reason for unlocking “${reasonRequest.label}” (optional)`
                    : `Reason for requesting changes on “${reasonRequest.label}”`}
            </label>
            <textarea
              id={reasonId}
              ref={reasonRef}
              value={reasonDraft}
              onChange={(event) => setReasonDraft(event.target.value)}
              rows={3}
              required={reasonRequired(reasonRequest.kind)}
              aria-describedby={`${reasonId}-hint`}
              aria-invalid={reasonError !== null}
            />
            <p id={`${reasonId}-hint`} className="muted small-text">
              {reasonRequired(reasonRequest.kind)
                ? 'A reason is required. It is recorded with the review action.'
                : 'An optional reason is recorded with the unlock for the audit.'}
            </p>
            {reasonError !== null ? (
              <p className="requirements-warning" role="alert">
                {reasonError}
              </p>
            ) : null}
            <div className="requirements-actions">
              <button
                type="submit"
                className="button button-small button-primary"
                disabled={
                  busy !== null ||
                  (reasonRequired(reasonRequest.kind) &&
                    reasonDraft.trim() === '')
                }
              >
                {busy !== null
                  ? 'Working…'
                  : reasonRequest.kind === 'return'
                    ? 'Return for changes'
                    : reasonRequest.kind === 'reopen'
                      ? 'Reopen document'
                      : reasonRequest.kind === 'unlock'
                        ? 'Unlock block'
                        : 'Request changes'}
              </button>
              <button
                type="button"
                className="button button-small button-quiet"
                onClick={closeReasonForm}
                disabled={busy !== null}
              >
                Cancel
              </button>
            </div>
          </form>
        ) : null}
      </section>

      <footer className="requirements-footer">
        <span title={projection.manifestDigest}>
          Manifest {formatDigest(projection.manifestDigest)}
        </span>
        <span className="muted small-text">
          {template.id}@{template.version}
        </span>
      </footer>
    </aside>
  );
}
