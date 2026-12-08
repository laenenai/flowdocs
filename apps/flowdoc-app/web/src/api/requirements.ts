import { localizedText } from './text';
import type {
  BlockStatus,
  CheckStatus,
  DocumentStatus,
  PolicyReason,
  ReasonRequestKind,
  RequirementAction,
  RequirementBlock,
  RequirementProgress,
  RequirementSection,
  RequirementSummary,
  RequirementTone,
  RequirementsProjection,
  SectionBlockGroup,
  SectionStatus,
} from './types';

const LIFECYCLE_ACTIONS: readonly RequirementAction[] = [
  'submit',
  'accept',
  'return',
  'reopen',
];

const ACTION_LABELS: Record<RequirementAction, string> = {
  open: 'Open block',
  restore: 'Restore block',
  approve: 'Approve',
  request_changes: 'Request changes',
  mark_blocking: 'Mark comment blocking',
  unlock: 'Unlock block',
  lock: 'Re-lock block',
  submit: 'Submit for review',
  accept: 'Accept document',
  return: 'Return for changes',
  reopen: 'Reopen document',
};

/** The display name for a review lifecycle action. */
export function reviewActionLabel(action: RequirementAction): string {
  return ACTION_LABELS[action];
}

/**
 * Review denials and re-opens must be explained; an unlock reason is optional
 * audit context. The panel uses this rule for both validation and copy.
 */
export function reasonRequired(kind: ReasonRequestKind): boolean {
  return kind !== 'unlock';
}

const DOCUMENT_STATUS_LABELS: Record<DocumentStatus, string> = {
  draft: 'Draft',
  ready: 'Ready to submit',
  submitted: 'Submitted for review',
  accepted: 'Accepted',
  returned: 'Returned for changes',
  reopened: 'Reopened',
};

const DOCUMENT_STATUS_TONES: Record<DocumentStatus, RequirementTone> = {
  draft: 'neutral',
  ready: 'info',
  submitted: 'info',
  accepted: 'success',
  returned: 'warning',
  reopened: 'warning',
};

const DOCUMENT_STATUS_HINTS: Record<DocumentStatus, string> = {
  draft:
    'Complete every required block, pass blocking checks, and resolve blocking comments before submitting.',
  ready: 'All submission requirements are met. Submit the document for review when ready.',
  submitted:
    'A reviewer must approve every required block at its current digest before the document can be accepted.',
  accepted: 'The document is accepted at its current manifest digest.',
  returned:
    'A reviewer returned the document for changes. Address the reason and submit it again.',
  reopened:
    'An accepted document was reopened and needs a fresh review before it can be accepted again.',
};

const SECTION_STATUS_LABELS: Record<SectionStatus, string> = {
  draft: 'Draft',
  in_review: 'In review',
  approved: 'Approved',
  changes_requested: 'Changes requested',
};

const SECTION_STATUS_TONES: Record<SectionStatus, RequirementTone> = {
  draft: 'neutral',
  in_review: 'info',
  approved: 'success',
  changes_requested: 'danger',
};

const BLOCK_STATUS_LABELS: Record<BlockStatus, string> = {
  draft: 'Not reviewed',
  approved: 'Approved',
  changes_requested: 'Changes requested',
  stale: 'Changed since it was approved',
};

const BLOCK_STATUS_TONES: Record<BlockStatus, RequirementTone> = {
  draft: 'neutral',
  approved: 'success',
  changes_requested: 'danger',
  stale: 'warning',
};

const CHECK_STATUS_LABELS: Record<CheckStatus, string> = {
  pass: 'Passed',
  fail: 'Failed',
  skipped: 'Not applicable',
  pending: 'Pending',
  unknown: 'Unknown',
};

const CHECK_STATUS_TONES: Record<CheckStatus, RequirementTone> = {
  pass: 'success',
  fail: 'danger',
  skipped: 'neutral',
  pending: 'warning',
  unknown: 'neutral',
};

export function requirementStatusLabel(status: DocumentStatus): string {
  return DOCUMENT_STATUS_LABELS[status];
}

export function requirementStatusTone(status: DocumentStatus): RequirementTone {
  return DOCUMENT_STATUS_TONES[status];
}

export function requirementStatusHint(status: DocumentStatus): string {
  return DOCUMENT_STATUS_HINTS[status];
}

export function blockStatusLabel(status: BlockStatus): string {
  return BLOCK_STATUS_LABELS[status];
}

export function blockStatusTone(status: BlockStatus): RequirementTone {
  return BLOCK_STATUS_TONES[status];
}

export function sectionStatusLabel(status: SectionStatus): string {
  return SECTION_STATUS_LABELS[status];
}

export function sectionStatusTone(status: SectionStatus): RequirementTone {
  return SECTION_STATUS_TONES[status];
}

export function checkStatusLabel(status: CheckStatus): string {
  return CHECK_STATUS_LABELS[status];
}

export function checkStatusTone(status: CheckStatus): RequirementTone {
  return CHECK_STATUS_TONES[status];
}

function normalizedProgress(
  met: number,
  total: number,
): {
  met: number;
  total: number;
  percent: number;
} {
  const safeTotal = Math.max(0, Math.floor(total));
  const safeMet = Math.max(0, Math.min(Math.floor(met), safeTotal));
  return {
    met: safeMet,
    total: safeTotal,
    percent:
      safeTotal === 0 ? 100 : Math.round((safeMet / safeTotal) * 100),
  };
}

/** Required-block completion for submission, separate from the blocker gate. */
export function submissionProgress(
  summary: Pick<
    RequirementSummary,
    'requiredMet' | 'requiredTotal' | 'submissionMet'
  >,
): RequirementProgress {
  const progress = normalizedProgress(
    summary.requiredMet,
    summary.requiredTotal,
  );
  return {
    ...progress,
    complete: summary.submissionMet,
    label:
      progress.total === 0
        ? 'No required blocks'
        : `${progress.met} of ${progress.total} required blocks complete`,
  };
}

/** Required-block approvals for acceptance. */
export function approvalProgress(
  summary: Pick<RequirementSummary, 'requiredApproved' | 'requiredTotal'>,
): RequirementProgress {
  const progress = normalizedProgress(
    summary.requiredApproved,
    summary.requiredTotal,
  );
  return {
    ...progress,
    complete: progress.total === 0 || progress.met === progress.total,
    label:
      progress.total === 0
        ? 'No required blocks'
        : `${progress.met} of ${progress.total} required blocks approved`,
  };
}

/** Required-block completion for one section. */
export function sectionProgress(
  section: Pick<RequirementSection, 'requiredMet' | 'requiredTotal'>,
): RequirementProgress {
  const progress = normalizedProgress(
    section.requiredMet,
    section.requiredTotal,
  );
  return {
    ...progress,
    complete: progress.total === 0 || progress.met === progress.total,
    label:
      progress.total === 0
        ? 'No required blocks'
        : `${progress.met} of ${progress.total} required complete`,
  };
}

export function hasAction(
  actions: readonly RequirementAction[],
  action: RequirementAction,
): boolean {
  return actions.includes(action);
}

/**
 * The lifecycle buttons to show, in primary-first order. The server's
 * `allowedActions` already account for the actor's role and the document
 * status, so the UI never re-derives permissions.
 */
export function visibleDocumentActions(
  actions: readonly RequirementAction[],
): RequirementAction[] {
  return LIFECYCLE_ACTIONS.filter((action) => actions.includes(action));
}

/** The most prominent action the current actor may take, if any. */
export function primaryAction(
  actions: readonly RequirementAction[],
): RequirementAction | null {
  return visibleDocumentActions(actions)[0] ?? null;
}

/** Compact, deterministic UTC label for a review timestamp. */
export function reviewTimestampLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  const iso = date.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function requirementBlockLabel(
  block: Pick<RequirementBlock, 'label'>,
  locale = 'en',
): string {
  return localizedText(block.label, locale) || 'Untitled block';
}

export function requirementBlockInstructions(
  block: Pick<RequirementBlock, 'instructions'>,
  locale = 'en',
): string | null {
  return localizedText(block.instructions, locale) || null;
}

/**
 * Groups blocks under their ordered sections. A flat document (or a block
 * whose live section is not in the projection) still gets one unlabelled
 * trailing group so nothing disappears from the checklist.
 */
export function sectionBlockGroups(
  projection: Pick<RequirementsProjection, 'sections' | 'blocks'>,
  locale = 'en',
): SectionBlockGroup[] {
  const groups: SectionBlockGroup[] = [...projection.sections]
    .sort((left, right) => left.ordinal - right.ordinal)
    .map((section) => ({
      key: section.key,
      label: localizedText(section.label, locale) || section.key,
      instructions: localizedText(section.instructions, locale) || null,
      ordinal: section.ordinal,
      status: section.status,
      statusLabel: sectionStatusLabel(section.status),
      canUnlock: section.canUnlock,
      requiredTotal: section.requiredTotal,
      requiredMet: section.requiredMet,
      progress: sectionProgress(section),
      blocks: [],
    }));
  const byKey = new Map(groups.map((group) => [group.key, group]));
  const ungrouped: RequirementBlock[] = [];

  for (const block of projection.blocks) {
    const group =
      block.sectionKey === null ? undefined : byKey.get(block.sectionKey);
    if (group === undefined) {
      ungrouped.push(block);
    } else {
      group.blocks.push(block);
    }
  }

  if (ungrouped.length > 0) {
    groups.push({
      key: '',
      // A flat document has no sections at all, so its trailing group stays
      // unlabelled. A sectioned document with a block whose membership is not
      // in the projection names the group instead of hiding the block.
      label: projection.sections.length > 0 ? 'Outside sections' : '',
      instructions: null,
      ordinal: Number.MAX_SAFE_INTEGER,
      status: 'draft',
      statusLabel: sectionStatusLabel('draft'),
      canUnlock: false,
      requiredTotal: 0,
      requiredMet: 0,
      progress: sectionProgress({ requiredMet: 0, requiredTotal: 0 }),
      blocks: ungrouped,
    });
  }

  return groups;
}

/** The lock badge text for a protected block, or `null` when it is editable. */
export function lockLabel(
  block: Pick<RequirementBlock, 'readonly' | 'locked'>,
): string | null {
  if (!block.readonly) {
    return null;
  }
  return block.locked ? 'Locked' : 'Unlocked';
}

/** Whether the caller may unlock this protected block under section policy. */
export function canUnlock(
  block: Pick<RequirementBlock, 'readonly' | 'canUnlock'>,
): boolean {
  return block.readonly && block.canUnlock;
}

/** Renders a policy denial with its remediation in one sentence. */
export function policyReasonLabel(reason: PolicyReason): string {
  const message = reason.message.trim();
  const remediation = reason.remediation?.trim() ?? '';
  if (message === '') {
    return remediation === '' ? 'This action is not allowed.' : remediation;
  }
  return remediation === '' ? message : `${message} — ${remediation}`;
}

function withGuidance(message: string, guidance: string): string {
  return `${message} — ${guidance}`;
}

/**
 * Review failures keep the server's own words and add the next step. The
 * server distinguishes 403 (role/self-approval), 409 (state, stale digest or
 * blockers) and 422 (a required field such as a reason).
 */
export function describeReviewError(error: unknown): string {
  const status = errorStatus(error);
  const detail =
    error instanceof Error && error.message.trim() !== ''
      ? error.message.trim()
      : '';

  if (status === 403) {
    if (/Authors cannot review their own document/i.test(detail)) {
      return withGuidance(
        detail,
        'ask another reviewer to approve this document.',
      );
    }
    if (/unlock|re-?lock|lock this block/i.test(detail)) {
      return withGuidance(
        detail,
        'you need edit permission on that section, an override role, or an owner.',
      );
    }
    return withGuidance(
      detail || 'Review action denied',
      'you need review permission for that action.',
    );
  }
  if (status === 409) {
    if (/changed since|stale|BlockChanged|DocumentChanged/i.test(detail)) {
      return withGuidance(
        detail || 'The document changed since it was loaded',
        'This changed since it was approved; refresh the checklist and review the latest content.',
      );
    }
    return withGuidance(
      detail || 'The document is not ready for that action',
      'refresh the checklist and try again.',
    );
  }
  if (status === 422) {
    return withGuidance(
      detail || 'The request was rejected by validation',
      'check the required fields and try again.',
    );
  }
  if (status === 404) {
    return withGuidance(
      detail || 'That item was not found',
      'refresh the checklist and try again.',
    );
  }
  if (detail !== '') {
    return detail;
  }
  return 'Something went wrong.';
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return null;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

/**
 * Turns a requirements API failure into guidance a reader can act on. The
 * status is duck-typed so this module never imports the API client.
 */
export function describeRequirementsError(error: unknown): string {
  const status = errorStatus(error);
  if (status === 401 || status === 403) {
    return "You do not have access to this document's requirements.";
  }
  if (status === 404) {
    return 'This document no longer exists.';
  }
  if (status === 0) {
    return 'The server could not be reached.';
  }
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message;
  }
  return 'Something went wrong.';
}
