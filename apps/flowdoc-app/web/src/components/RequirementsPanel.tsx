import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  acceptDocument,
  reopenDocument,
  returnDocument,
  submitDocument,
} from '../api/client';
import {
  approvalProgress,
  blockStatusLabel,
  blockStatusTone,
  checkStatusLabel,
  checkStatusTone,
  describeReviewError,
  lockLabel,
  policyReasonLabel,
  primaryAction,
  reasonRequired,
  requirementBlockInstructions,
  requirementBlockLabel,
  requirementStatusLabel,
  requirementStatusTone,
  reviewActionLabel,
  reviewTimestampLabel,
  sectionBlockGroups,
  sectionStatusTone,
  submissionProgress,
  visibleDocumentActions,
} from '../api/requirements';
import { localizedText } from '../api/text';
import type {
  RequirementAction,
  RequirementBlock,
  RequirementsProjection,
  RequirementTone,
  ReviewerSignoff,
} from '../api/types';

type RequirementsPanelProps = {
  documentId: string;
  projection: RequirementsProjection | null;
  loading: boolean;
  error: string | null;
  onRefresh: () => Promise<void>;
  locale?: string;
};

/** The reason kinds the Phase 1 reason form collects. */
type ReasonKind = 'return' | 'reopen';

const BUSY_LABELS: Partial<Record<RequirementAction, string>> = {
  submit: 'Submitting…',
  accept: 'Accepting…',
  return: 'Returning…',
  reopen: 'Reopening…',
};

/** A blank reason is rejected with the copy reviewers see inline. */
const REASON_MESSAGES: Record<ReasonKind, string> = {
  return: 'Explain why this document is being returned.',
  reopen: 'Explain why this document is being reopened.',
};

function pillClass(tone: RequirementTone): string {
  return `requirements-pill requirements-pill-${tone}`;
}

function signoffLabel(decision: ReviewerSignoff['decision']): string {
  return decision === 'approved' ? 'Approved' : 'Changes requested';
}

/**
 * The requirements checklist beside the editor: document status, submission
 * and approval progress, template checks, and per-block state. Presentational
 * and controlled — the page owns the projection (`useRequirements`) and hands
 * it down with `onRefresh`; the panel performs the document lifecycle actions
 * (submit, accept, return, reopen) and reports every write by refreshing.
 */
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
  const [busy, setBusy] = useState<RequirementAction | 'refresh' | null>(null);
  const [reasonRequest, setReasonRequest] = useState<ReasonKind | null>(null);
  const [reasonDraft, setReasonDraft] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);

  const reasonId = useId();
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  const actionTriggerRef = useRef<HTMLElement | null>(null);
  const prevReasonRequestRef = useRef<ReasonKind | null>(null);

  // Focus the reason field when its form opens, and hand focus back to the
  // lifecycle button that opened it once the form closes.
  useEffect(() => {
    if (reasonRequest !== null) {
      reasonRef.current?.focus();
    } else if (prevReasonRequestRef.current !== null) {
      actionTriggerRef.current?.focus();
    }
    prevReasonRequestRef.current = reasonRequest;
  }, [reasonRequest]);

  async function handleRefresh(): Promise<void> {
    if (busy !== null) {
      return;
    }
    setBusy('refresh');
    setActionError(null);
    try {
      await onRefresh();
    } catch {
      // The caller reports refresh failures through the `error` prop.
    } finally {
      setBusy(null);
    }
  }

  /**
   * Runs one lifecycle action, refreshes the projection on success, and
   * surfaces the server's own words on failure. Returns whether the write
   * committed.
   */
  async function perform(
    action: RequirementAction,
    run: () => Promise<unknown>,
  ): Promise<boolean> {
    if (busy !== null) {
      return false;
    }
    setBusy(action);
    setActionError(null);
    setNotice(null);

    try {
      await run();
    } catch (cause) {
      setActionError(describeReviewError(cause));
      setBusy(null);
      return false;
    }

    try {
      await onRefresh();
    } catch {
      // The write already committed; the caller reports the failed refresh
      // through the `error` prop.
    }
    setBusy(null);
    setNotice(`${reviewActionLabel(action)} saved.`);
    return true;
  }

  function handleDocumentAction(
    event: MouseEvent<HTMLButtonElement>,
    action: RequirementAction,
  ): void {
    const current = projection;
    if (current === null) {
      return;
    }

    if (action === 'submit') {
      void perform('submit', () =>
        submitDocument(documentId, current.manifestDigest),
      );
      return;
    }
    if (action === 'accept') {
      void perform('accept', () =>
        acceptDocument(documentId, current.manifestDigest, undefined),
      );
      return;
    }
    if (action === 'return' || action === 'reopen') {
      openReasonForm(action, event.currentTarget);
    }
  }

  function openReasonForm(kind: ReasonKind, trigger: HTMLElement): void {
    if (busy !== null) {
      return;
    }
    actionTriggerRef.current = trigger;
    setReasonDraft('');
    setReasonError(null);
    setReasonRequest(kind);
  }

  function closeReasonForm(): void {
    setReasonRequest(null);
    setReasonDraft('');
    setReasonError(null);
  }

  async function submitReasonForm(
    event: FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    const current = projection;
    if (reasonRequest === null || current === null) {
      return;
    }

    const reason = reasonDraft.trim();
    if (reasonRequired(reasonRequest) && reason === '') {
      setReasonError(REASON_MESSAGES[reasonRequest]);
      return;
    }
    setReasonError(null);

    const saved = await perform(
      reasonRequest,
      reasonRequest === 'return'
        ? () => returnDocument(documentId, current.manifestDigest, reason)
        : () => reopenDocument(documentId, reason),
    );
    if (saved) {
      closeReasonForm();
    }
  }

  function renderBlock(block: RequirementBlock): ReactNode {
    const label = requirementBlockLabel(block, locale);
    const instructions = requirementBlockInstructions(block, locale);
    const lockText = lockLabel(block);
    return (
      <li className="requirements-block" key={block.blockId}>
        <div className="requirements-block-head">
          <span className="requirements-block-label">{label}</span>
          <span className="requirements-flag">
            {block.required ? 'Required' : 'Optional'}
          </span>
          {lockText !== null ? (
            <span
              className={`requirements-lock requirements-lock-${
                block.locked ? 'locked' : 'unlocked'
              }`}
            >
              {lockText}
            </span>
          ) : null}
          <span className={pillClass(blockStatusTone(block.status))}>
            {blockStatusLabel(block.status)}
          </span>
        </div>
        {instructions !== null ? (
          <p className="requirements-block-instructions">{instructions}</p>
        ) : null}
      </li>
    );
  }

  const template = projection?.template ?? null;

  const header = (
    <header className="requirements-header">
      <div className="requirements-title">
        <h2>Requirements</h2>
        {template !== null ? (
          <p className="requirements-template">
            {localizedText(template.label, locale) || template.id}{' '}
            <span className="muted">· v{template.version}</span>
          </p>
        ) : null}
      </div>
      <div className="requirements-header-actions">
        {projection !== null ? (
          <span
            className={pillClass(requirementStatusTone(projection.status))}
            role="status"
          >
            {requirementStatusLabel(projection.status)}
          </span>
        ) : null}
        <button
          type="button"
          className="button button-small"
          onClick={() => void handleRefresh()}
          disabled={busy !== null || loading}
        >
          {busy === 'refresh' || loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
    </header>
  );

  const banners = (
    <>
      {error !== null ? (
        <div className="banner banner-error requirements-banner" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="button button-small"
            onClick={() => void handleRefresh()}
            disabled={busy !== null || loading}
          >
            Try again
          </button>
        </div>
      ) : null}
      {actionError !== null ? (
        <div className="banner banner-error requirements-banner" role="alert">
          <span>{actionError}</span>
        </div>
      ) : null}
      {notice !== null ? (
        <p className="requirements-notice" role="status">
          {notice}
        </p>
      ) : null}
    </>
  );

  let body: ReactNode;
  if (projection === null) {
    body =
      error === null ? (
        <p className="requirements-loading" aria-busy={loading}>
          Loading the checklist…
        </p>
      ) : null;
  } else if (projection.template === null) {
    body = (
      <div className="requirements-empty">
        <p className="requirements-empty-title">No template requirements</p>
        <p className="requirements-empty-hint">
          This document was not created from a template, so there is nothing
          to complete or review.
        </p>
      </div>
    );
  } else {
    const actions = visibleDocumentActions(projection.allowedActions);
    const primary = primaryAction(projection.allowedActions);
    const groups = sectionBlockGroups(projection, locale);
    const submission = submissionProgress(projection.summary);
    const approval = approvalProgress(projection.summary);
    const statusEvent = projection.latestStatusEvent;
    const signoff = projection.latestSignoff;

    body = (
      <>
        <section className="requirements-section" aria-label="Progress">
          <h3>Progress</h3>
          <div className="requirements-progress-row">
            <span className="requirements-progress-label">
              {submission.label}
            </span>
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
              <span style={{ width: `${submission.percent}%` }} />
            </div>
          </div>
          <div className="requirements-progress-row">
            <span className="requirements-progress-label">
              {approval.label}
            </span>
            <div
              className={`requirements-progress-bar${
                approval.complete ? ' is-complete' : ''
              }`}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={approval.percent}
              aria-label={`Approval progress: ${approval.label}`}
            >
              <span style={{ width: `${approval.percent}%` }} />
            </div>
          </div>
          {projection.summary.blockingComments > 0 ? (
            <p className="requirements-blocking">
              {projection.summary.blockingComments} blocking comment
              {projection.summary.blockingComments === 1 ? '' : 's'}
            </p>
          ) : null}
        </section>

        <section className="requirements-section" aria-label="Review actions">
          <h3>Review actions</h3>
          {actions.length === 0 ? (
            <p className="muted">No document actions are available to you.</p>
          ) : (
            <div className="requirements-actions">
              {actions.map((action) => (
                <button
                  type="button"
                  key={action}
                  className={`button button-small${
                    action === primary ? ' button-primary' : ''
                  }`}
                  onClick={(event) => handleDocumentAction(event, action)}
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
            <form
              className="requirements-reason"
              aria-label={
                reasonRequest === 'return' ? 'Return reason' : 'Reopen reason'
              }
              onSubmit={submitReasonForm}
            >
              <label htmlFor={reasonId}>Reason</label>
              <textarea
                id={reasonId}
                ref={reasonRef}
                rows={3}
                value={reasonDraft}
                onChange={(event) => setReasonDraft(event.target.value)}
                aria-required={reasonRequired(reasonRequest)}
                aria-invalid={reasonError !== null}
                aria-describedby={reasonError !== null ? `${reasonId}-error` : undefined}
              />
              {reasonError !== null ? (
                <p
                  className="requirements-warning"
                  role="alert"
                  id={`${reasonId}-error`}
                >
                  {reasonError}
                </p>
              ) : null}
              <div className="requirements-actions">
                <button
                  type="submit"
                  className="button button-small button-primary"
                  disabled={busy !== null}
                >
                  Confirm
                </button>
                <button
                  type="button"
                  className="button button-small"
                  onClick={closeReasonForm}
                  disabled={busy !== null}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : null}
        </section>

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

        {projection.checks.length > 0 ? (
          <section className="requirements-section" aria-label="Template checks">
            <h3>Checks</h3>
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

        {groups.length > 0 ? (
          <section className="requirements-section" aria-label="Template blocks">
            <h3>Blocks</h3>
            {groups.map((group) => (
              <div
                className="requirements-group"
                key={group.key === '' ? '__ungrouped' : group.key}
              >
                {group.label !== '' ? (
                  <div className="requirements-group-head">
                    <h4>{group.label}</h4>
                    <span
                      className={pillClass(sectionStatusTone(group.status))}
                    >
                      {group.statusLabel}
                    </span>
                  </div>
                ) : null}
                <ul className="requirements-block-list">
                  {group.blocks.map((block) => renderBlock(block))}
                </ul>
              </div>
            ))}
          </section>
        ) : null}

        {statusEvent !== null || signoff !== null ? (
          <section
            className="requirements-section"
            aria-label="Review history"
          >
            <h3>Review history</h3>
            {statusEvent !== null ? (
              <p className="requirements-history-line">
                Last event:{' '}
                <strong>{reviewActionLabel(statusEvent.event)}</strong> by{' '}
                <span>{statusEvent.actorName}</span>{' '}
                <span className="requirements-timestamp">
                  {reviewTimestampLabel(statusEvent.createdAt)}
                </span>
                {statusEvent.reason !== null ? (
                  <span className="requirements-history-reason">
                    {' '}
                    — {statusEvent.reason}
                  </span>
                ) : null}
              </p>
            ) : null}
            {signoff !== null ? (
              <p className="requirements-history-line">
                Last sign-off: <strong>{signoffLabel(signoff.decision)}</strong>{' '}
                by <span>{signoff.reviewerName}</span>{' '}
                <span className="requirements-timestamp">
                  {reviewTimestampLabel(signoff.createdAt)}
                </span>
              </p>
            ) : null}
          </section>
        ) : null}
      </>
    );
  }

  return (
    <aside
      className="requirements-panel"
      aria-label="Document requirements"
      aria-busy={busy !== null || loading}
    >
      {header}
      {banners}
      {body}
    </aside>
  );
}
