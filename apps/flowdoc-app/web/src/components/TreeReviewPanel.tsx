import { useState } from 'react';

import { ApiError } from '../api/client';
import {
  acceptTree,
  acceptTreeSection,
  reopenTree,
  reopenTreeSection,
  returnTree,
  returnTreeSection,
  setTreeBlockLock,
  submitTreeSection,
  type TreeRequirements,
  type TreeRequirementBlock,
  type TreeSectionRequirement,
} from '../api/review';
import { localizedText } from '../api/text';
import { SectionChecks } from './SectionChecks';

export type TreeReviewPanelProps = {
  documentId: string;
  projection: TreeRequirements | null;
  loading: boolean;
  error: string | null;
  onRefresh(): Promise<void>;
};

function describeActionError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) return 'The server could not be reached. Try again.';
    if (error.status === 401) return 'Your session has expired. Sign in again.';
    if (error.status === 403) {
      return 'The server refused this review action. A different reviewer may be required.';
    }
    if (error.status === 409) {
      return 'This section changed since it was loaded. Refresh and try again.';
    }
    if (error.status === 422) return error.message;
  }
  return error instanceof Error && error.message.trim() !== ''
    ? error.message
    : 'The review action failed. Try again.';
}

function blockLabel(block: TreeRequirementBlock): string {
  const label = localizedText(block.label);
  return label === '' ? block.blockKey : label;
}

function SectionRow({
  documentId,
  section,
  busy,
  reason,
  onReason,
  run,
}: {
  documentId: string;
  section: TreeSectionRequirement;
  busy: boolean;
  reason: string;
  onReason(value: string): void;
  run(operation: () => Promise<unknown>): void;
}) {
  const label = localizedText(section.label) || section.sectionTypeKey;
  const actions = new Set(section.allowedActions);
  const submitBlocked = !section.blockingChecksPass || !section.requiredMet;
  const reasonMissing = reason.trim() === '';

  return (
    <li className="review-section" data-node-id={section.nodeId}>
      <div className="review-section-heading">
        <h3>{label}</h3>
        <span className={`review-state is-${section.state}`}>{section.state}</span>
        <span className="muted">
          {section.sectionTypeKey} · review {section.review}
        </span>
      </div>

      <ul className="review-block-list" aria-label={`Blocks in ${label}`}>
        {section.blocks.map((block) => (
          <li key={block.blockId} className="review-block">
            <code className="review-block-key">{block.blockKey}</code>
            <span>{blockLabel(block)}</span>
            <span className="muted">
              {block.blockType} · {block.required ? 'required' : 'optional'} ·{' '}
              {block.present ? 'present' : 'missing'}
              {block.readonly ? ` · ${block.locked ? 'locked' : 'unlocked'}` : ''}
            </span>
            {block.readonly &&
            actions.has(block.locked ? 'unlock' : 'lock') &&
            (!block.locked || block.canUnlock) ? (
              <button
                type="button"
                className="button button-small"
                disabled={busy}
                onClick={() =>
                  run(() =>
                    setTreeBlockLock(documentId, section.nodeId, block.blockId, !block.locked),
                  )
                }
              >
                {block.locked ? 'Unlock' : 'Lock'} {blockLabel(block)}
              </button>
            ) : null}
          </li>
        ))}
      </ul>

      <SectionChecks checks={section.checks} />

      {section.latestSignoff !== null && section.latestSignoff.reason !== null ? (
        <p className="review-signoff-reason">
          {section.latestSignoff.decision === 'return' ? 'Returned' : 'Decision'} by{' '}
          {section.latestSignoff.actorName}: {section.latestSignoff.reason}
        </p>
      ) : null}

      {!section.blockingChecksPass ? (
        <p className="review-blocked-reason">
          Submit stays disabled until every blocking check passes.
        </p>
      ) : !section.requiredMet ? (
        <p className="review-blocked-reason">
          Submit stays disabled until every required block is present.
        </p>
      ) : null}

      <label className="review-reason-field">
        <span>Reason for {label}</span>
        <textarea
          value={reason}
          rows={2}
          onChange={(event) => onReason(event.currentTarget.value)}
        />
      </label>

      <div className="review-actions">
        {actions.has('submit') ? (
          <button
            type="button"
            className="button button-primary"
            disabled={busy || submitBlocked}
            onClick={() =>
              run(() => submitTreeSection(documentId, section.nodeId, section.digest))
            }
          >
            Submit {label}
          </button>
        ) : null}
        {actions.has('accept') ? (
          <button
            type="button"
            className="button button-primary"
            disabled={busy}
            onClick={() =>
              run(() =>
                acceptTreeSection(
                  documentId,
                  section.nodeId,
                  section.digest,
                  reason.trim() === '' ? undefined : reason,
                ),
              )
            }
          >
            Accept {label}
          </button>
        ) : null}
        {actions.has('return') ? (
          <button
            type="button"
            className="button"
            disabled={busy || reasonMissing}
            onClick={() =>
              run(() =>
                returnTreeSection(documentId, section.nodeId, section.digest, reason),
              )
            }
          >
            Return {label}
          </button>
        ) : null}
        {actions.has('reopen') ? (
          <button
            type="button"
            className="button"
            disabled={busy || reasonMissing}
            onClick={() =>
              run(() => reopenTreeSection(documentId, section.nodeId, reason))
            }
          >
            Reopen {label}
          </button>
        ) : null}
      </div>
    </li>
  );
}

/**
 * The section review panel. Every action shown comes from the projection's
 * `allowedActions` (and each section's), so the author's Submit, the
 * reviewer's Accept, and the tree-level Accept are all server decisions. The
 * panel never infers self-approval or blocking-check policy.
 */
export function TreeReviewPanel({
  documentId,
  projection,
  loading,
  error,
  onRefresh,
}: TreeReviewPanelProps) {
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [treeReason, setTreeReason] = useState('');
  const [treeReturnExcluded, setTreeReturnExcluded] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  function run(operation: () => Promise<unknown>): void {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    operation()
      .then(() => onRefresh())
      .catch((failure: unknown) => setActionError(describeActionError(failure)))
      .finally(() => setBusy(false));
  }

  if (loading && projection === null) {
    return (
      <aside className="review-panel" aria-label="Tree review">
        <div className="loading-panel" aria-busy="true">
          Loading review requirements…
        </div>
      </aside>
    );
  }
  if (error !== null) {
    return (
      <aside className="review-panel" aria-label="Tree review">
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      </aside>
    );
  }
  if (projection === null) {
    return (
      <aside className="review-panel" aria-label="Tree review">
        <p className="muted">Review requirements are unavailable.</p>
      </aside>
    );
  }

  const treeActions = new Set(projection.allowedActions);
  const treeReasonMissing = treeReason.trim() === '';
  const requiredTreeSections = projection.sections.filter(
    (section) => section.review === 'required',
  );
  const treeReturnNodeIds = requiredTreeSections
    .filter((section) => treeReturnExcluded[section.nodeId] !== true)
    .map((section) => section.nodeId);
  const treeReturnBlocked =
    treeReasonMissing || treeReturnNodeIds.length === 0;

  return (
    <aside className="review-panel" aria-label="Tree review">
      <header className="review-heading">
        <h2>Review</h2>
        <span className={`review-state is-${projection.state}`}>{projection.state}</span>
        <span className="muted">
          {projection.summary.requiredAccepted}/{projection.summary.requiredTotal}{' '}
          required accepted · {projection.summary.blockingFailures} blocking
          failure(s)
        </span>
        {projection.template !== null ? (
          <span className="muted">
            {localizedText(projection.template.label)} · {projection.template.id}@
            {projection.template.version}
          </span>
        ) : null}
      </header>

      {actionError !== null ? (
        <div className="banner banner-error" role="alert">
          {actionError}
        </div>
      ) : null}

      {treeActions.has('accept') ||
      treeActions.has('return') ||
      treeActions.has('reopen') ? (
        <div className="review-tree-actions">
          {treeActions.has('return') || treeActions.has('reopen') ? (
            <label className="review-reason-field">
              <span>Reason for the tree</span>
              <textarea
                value={treeReason}
                rows={2}
                onChange={(event) => setTreeReason(event.currentTarget.value)}
              />
            </label>
          ) : null}
          {treeActions.has('return') ? (
            <fieldset className="review-tree-return-sections">
              <legend>Required sections to return</legend>
              {requiredTreeSections.map((section) => {
                const label =
                  localizedText(section.label) || section.sectionTypeKey;
                return (
                  <label key={section.nodeId} className="review-tree-return-option">
                    <input
                      type="checkbox"
                      aria-label={`Include ${label} in the tree return`}
                      checked={treeReturnExcluded[section.nodeId] !== true}
                      onChange={(event) => {
                        const excluded = !event.currentTarget.checked;
                        setTreeReturnExcluded((current) => ({
                          ...current,
                          [section.nodeId]: excluded,
                        }));
                      }}
                    />
                    <span>{label}</span>
                  </label>
                );
              })}
            </fieldset>
          ) : null}
          {treeActions.has('accept') ? (
            <button
              type="button"
              className="button button-primary"
              disabled={busy}
              onClick={() => run(() => acceptTree(documentId))}
            >
              Accept tree
            </button>
          ) : null}
          {treeActions.has('return') ? (
            <button
              type="button"
              className="button"
              disabled={busy || treeReturnBlocked}
              onClick={() =>
                run(() =>
                  returnTree(documentId, treeReturnNodeIds, treeReason),
                )
              }
            >
              Return tree
            </button>
          ) : null}
          {treeActions.has('reopen') ? (
            <button
              type="button"
              className="button"
              disabled={busy || treeReasonMissing}
              onClick={() => run(() => reopenTree(documentId, treeReason))}
            >
              Reopen tree
            </button>
          ) : null}
        </div>
      ) : null}

      <ul className="review-sections" aria-label="Review sections">
        {projection.sections.map((section) => (
          <SectionRow
            key={section.nodeId}
            documentId={documentId}
            section={section}
            busy={busy}
            reason={reasons[section.nodeId] ?? ''}
            onReason={(value) =>
              setReasons((current) => ({ ...current, [section.nodeId]: value }))
            }
            run={run}
          />
        ))}
      </ul>
      {projection.sections.length === 0 ? (
        <p className="muted">This tree has no reviewable sections.</p>
      ) : null}
    </aside>
  );
}
