/**
 * Pure template types and presentation helpers shared by the gallery, the
 * create form and the API client. Nothing here performs I/O, so the strings
 * the UI shows can be tested without a DOM or a server.
 *
 * Shapes mirror `packages/server/src/templates/routes.ts` and
 * `packages/server/src/templates/types.ts`; keep them in sync.
 */

/** A string, or the locales a template currently supports. */
export type LocalizedText = string | {en?: string; ar?: string};

export type TemplateScope = 'bucket' | 'deployment';

/** A gallery card: enough metadata to preview and pin a version. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  requiredCount: number;
  optionalCount: number;
};

export type TemplateBlock = {
  key: string;
  type: string;
  level?: number;
  label: LocalizedText;
  required: boolean;
  instructions?: LocalizedText;
  initialText?: LocalizedText;
  initialItems?: string[];
  table?: {columns: string[]; initialRows?: string[][]};
  /** Schema 2 only: key of the section this block belongs to. */
  section?: string;
  /** Schema 2 only: the block starts locked and needs an explicit unlock. */
  readonly?: boolean;
};

/** One ordered section in a schema-2 manifest. */
export type TemplateSection = {
  key: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  /** Named ACL roles allowed to unlock a readonly block in this section. */
  lockOverrideRoles?: string[];
};

/** One named schema-2 role and its normalized section grants. */
export type TemplateAclRole = {
  label: LocalizedText;
  sections: Record<string, TemplateCapability[]>;
};

/** A pinned reference to a versioned workflow definition. */
export type TemplateWorkflowRef = {id: string; version: number};

export type TemplateManifest = {
  schema: 1 | 2;
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  /** Schema 1 only. */
  approval?: {mode: string; role: string};
  /** Schema 2 only. */
  workflow?: TemplateWorkflowRef;
  /** Schema 2 only. */
  sections?: TemplateSection[];
  /** Schema 2 only. */
  acl?: Record<string, TemplateAclRole>;
  blocks: TemplateBlock[];
  checks: unknown[];
};

/** The full manifest response from `/api/templates/:id/versions/:version`. */
export type TemplateDetail = {
  templateId: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  manifest: TemplateManifest;
};

/** One preview row, with its localized label and instructions already resolved. */
export type TemplateBlockView = {
  key: string;
  type: string;
  label: string;
  instructions: string | null;
  required: boolean;
};

export type TemplateBlockGroups = {
  required: TemplateBlockView[];
  optional: TemplateBlockView[];
};

export type TemplateCreateInput = {
  bucket: string;
  title: string;
  key?: string;
  templateId: string;
  templateVersion: string;
  locale?: string;
};

export type TemplateCreateBody = {
  title: string;
  key?: string;
  templateId: string;
  templateVersion: string;
  locale?: string;
};

// Requirements projection -------------------------------------------------
// Mirrors `packages/server/src/templates/types.ts`. These are the read shapes
// the checklist panel renders; writes are optimistic-concurrency token based.

export type DocumentStatus =
  | 'draft'
  | 'ready'
  | 'submitted'
  | 'accepted'
  | 'returned'
  | 'reopened';

export type BlockStatus =
  | 'draft'
  | 'approved'
  | 'changes_requested'
  | 'stale';

/** A section review status derived from its blocks; never stored. */
export type SectionStatus =
  | 'draft'
  | 'in_review'
  | 'approved'
  | 'changes_requested';

/** A capability a template can grant a role on a section. `edit` and `write`
 * are both accepted and normalize to the same grants; `write` is canonical. */
export type TemplateCapability =
  | 'read'
  | 'comment'
  | 'edit'
  | 'write'
  | 'review';

/** The capabilities the caller holds on one section; hints only. */
export type SectionCapabilities = {
  read: boolean;
  comment: boolean;
  write: boolean;
  review: boolean;
};

/** The reviewer-facing projection of one ordered document section. */
export type RequirementSection = {
  key: string;
  label: LocalizedText;
  instructions: LocalizedText | null;
  ordinal: number;
  status: SectionStatus;
  capabilities: SectionCapabilities;
  canUnlock: boolean;
  requiredTotal: number;
  requiredMet: number;
};

/** A document-level denial hint with the resolver's remediation. */
export type PolicyReason = {
  code: string;
  message: string;
  target: 'document' | 'section' | 'block' | 'comment';
  remediation?: string;
};

export type RequirementAction =
  | 'open'
  | 'restore'
  | 'approve'
  | 'request_changes'
  | 'mark_blocking'
  | 'unlock'
  | 'lock'
  | 'submit'
  | 'accept'
  | 'return'
  | 'reopen';

export type RequirementBlock = {
  blockId: string;
  key: string | null;
  label: LocalizedText;
  blockType: string;
  required: boolean;
  present: boolean;
  status: BlockStatus;
  instructions: LocalizedText | null;
  digest: string;
  stale: boolean;
  tracked: boolean;
  submissionMet: boolean;
  latestSignoff: ReviewerSignoff | null;
  allowedActions: RequirementAction[];
  /** Live section membership; `null` for a flat document. */
  sectionKey: string | null;
  /** Protected in the template and seeded locked. */
  readonly: boolean;
  /** The server-owned latest lock state; the event history is the audit. */
  locked: boolean;
  /** Whether the caller may unlock this block under the section policy. */
  canUnlock: boolean;
  /** The most recent lock/unlock audit event, if any. */
  lastLockEvent: {
    action: 'lock' | 'unlock';
    actorName: string;
    reason: string | null;
    at: string;
  } | null;
  /** A lock event happened after the latest acceptance. */
  changedSinceAcceptance: boolean;
};

export type RequirementSummary = {
  requiredTotal: number;
  requiredMet: number;
  requiredApproved: number;
  blockingComments: number;
  submissionMet: boolean;
};

export type RequirementComment = {
  threadId: string;
  blockId: string | null;
  blocking: boolean;
  resolved: boolean;
  quote?: string;
  /** The caller may mark or clear this thread's blocker. */
  canManageBlocking: boolean;
};

export type ReviewerSignoff = {
  blockId: string;
  decision: 'approved' | 'changes_requested';
  reason: string | null;
  reviewerName: string;
  createdAt: string;
};

export type ReviewerStatusEvent = {
  event: 'submit' | 'accept' | 'return' | 'reopen';
  reason: string | null;
  actorName: string;
  createdAt: string;
};

export type CheckStatus = 'pass' | 'fail' | 'skipped' | 'pending' | 'unknown';
export type CheckSeverity = 'blocking' | 'advisory';

export type CheckResult = {
  id: string;
  kind: string;
  blockId: string;
  status: CheckStatus;
  message: string;
  severity: CheckSeverity;
};

export type RequirementsProjection = {
  status: DocumentStatus;
  manifestDigest: string;
  template: {id: string; version: string; label: LocalizedText} | null;
  summary: RequirementSummary;
  blocks: RequirementBlock[];
  checks: CheckResult[];
  comments: RequirementComment[];
  /** Ordered document sections; empty for a flat schema-1 document. */
  sections: RequirementSection[];
  /** The pinned workflow and its projected state; `null` when untemplated. */
  workflow: {id: string; version: number; state: DocumentStatus} | null;
  /** The digest canonical form in force (`1` flat, `2` section-aware). */
  digestVersion: 1 | 2;
  /** Document-level denial hints and their remediation. */
  reasons: PolicyReason[];
  latestSignoff: ReviewerSignoff | null;
  latestStatusEvent: ReviewerStatusEvent | null;
  allowedActions: RequirementAction[];
  /**
   * The caller may mark or clear comment blockers. The server derives this
   * from the raw review capability, so the document author keeps it even
   * though self-approval hints are withheld.
   */
  canManageBlockingComments: boolean;
};

export type CommentBlockingControl = 'mark' | 'clear' | null;

export type RequirementTone =
  | 'neutral'
  | 'info'
  | 'success'
  | 'warning'
  | 'danger';

export type RequirementProgress = {
  met: number;
  total: number;
  percent: number;
  complete: boolean;
  label: string;
};

/** One section heading plus the blocks the panel lists beneath it. */
export type SectionBlockGroup = {
  key: string;
  label: string;
  instructions: string | null;
  ordinal: number;
  status: SectionStatus;
  statusLabel: string;
  canUnlock: boolean;
  requiredTotal: number;
  requiredMet: number;
  progress: RequirementProgress;
  blocks: RequirementBlock[];
};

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

export type ReasonRequestKind =
  | 'return'
  | 'reopen'
  | 'request_changes'
  | 'unlock';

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

function normalizedProgress(met: number, total: number): {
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

/** The server's explicit comment-blocking capability for the current actor. */
export function canManageBlockingComments(
  projection: Pick<RequirementsProjection, 'canManageBlockingComments'>,
): boolean {
  return projection.canManageBlockingComments;
}

/**
 * Which blocking control an open comment needs, or `null` when the caller
 * cannot manage this thread's blocker or it is resolved. The projection is
 * per-comment because a section-scoped reviewer may manage blockers only on
 * their sections. Clearing is never gated on another comment existing.
 */
export function commentBlockingControl(
  comment: Pick<
    RequirementComment,
    'canManageBlocking' | 'blocking' | 'resolved'
  >,
): CommentBlockingControl {
  if (!comment.canManageBlocking || comment.resolved) {
    return null;
  }
  return comment.blocking ? 'clear' : 'mark';
}

/** Shortens a SHA-256 digest for inline display while keeping it inspectable. */
export function formatDigest(digest: string, length = 10): string {
  if (digest === '') {
    return 'No digest';
  }
  const width =
    Number.isFinite(length) && length > 0 ? Math.floor(length) : 10;
  return digest.length <= width ? digest : `${digest.slice(0, width)}…`;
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

/** The hash a block row links to; the editor exposes `data-block-id`. */
export function blockOpenHref(blockId: string): string {
  return `#block-${encodeURIComponent(blockId)}`;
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
      progress: sectionProgress({requiredMet: 0, requiredTotal: 0}),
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

export type MarkdownImportAvailability = {
  allowed: boolean;
  reason: string | null;
};

/**
 * Whole-document Markdown import replaces the root, so it is only offered for
 * flat documents. A sectioned projection (digest version 2) keeps its section
 * wrappers and must edit blocks individually instead.
 */
export function markdownImportAvailability(
  projection: Pick<RequirementsProjection, 'digestVersion'> | null | undefined,
): MarkdownImportAvailability {
  if (projection !== null && projection !== undefined && projection.digestVersion >= 2) {
    return {
      allowed: false,
      reason:
        'Markdown import is not available for sectioned documents. Edit individual blocks instead.',
    };
  }
  return {allowed: true, reason: null};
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

/**
 * Resolves a localized value for `locale`, falling back to English and then to
 * any non-blank translation. Blank strings are treated as missing.
 */
export function localizedText(
  value: LocalizedText | null | undefined,
  locale = 'en',
): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }

  const translations = value as Record<string, string | undefined>;
  const preferred = translations[locale];
  if (typeof preferred === 'string' && preferred.trim() !== '') {
    return preferred;
  }

  const english = translations.en;
  if (typeof english === 'string' && english.trim() !== '') {
    return english;
  }

  for (const candidate of Object.values(translations)) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate;
    }
  }

  return '';
}

/** The human label for a gallery card or a preview header. */
export function templateLabel(
  template: Pick<TemplateSummary, 'label'>,
  locale = 'en',
): string {
  return localizedText(template.label, locale);
}

export function templateScopeLabel(scope: TemplateScope): string {
  return scope === 'deployment' ? 'Deployment template' : 'Bucket template';
}

export function blockCountLabel(count: number): string {
  return count === 1 ? '1 block' : `${count} blocks`;
}

/** "3 required · 2 optional", the card's block-count summary. */
export function templateBlockSummary(
  requiredCount: number,
  optionalCount: number,
): string {
  return `${requiredCount} required · ${optionalCount} optional`;
}

/** Splits a manifest into required and optional preview rows, preserving order. */
export function groupTemplateBlocks(
  manifest: Pick<TemplateManifest, 'blocks'>,
  locale = 'en',
): TemplateBlockGroups {
  const groups: TemplateBlockGroups = {required: [], optional: []};

  for (const block of manifest.blocks) {
    const view: TemplateBlockView = {
      key: block.key,
      type: block.type,
      label: localizedText(block.label, locale),
      instructions:
        block.instructions === undefined
          ? null
          : localizedText(block.instructions, locale) || null,
      required: block.required,
    };
    (block.required ? groups.required : groups.optional).push(view);
  }

  return groups;
}

/**
 * Builds the POST body for `/api/documents`. Text is trimmed and blank
 * optional fields are omitted, so the server sees the same defaults the form
 * advertises. The template version is always pinned.
 */
export function templateCreateBody(input: TemplateCreateInput): TemplateCreateBody {
  const key = input.key?.trim() ?? '';
  const locale = input.locale?.trim() ?? '';

  return {
    title: input.title.trim(),
    ...(key === '' ? {} : {key}),
    templateId: input.templateId.trim(),
    templateVersion: input.templateVersion.trim(),
    ...(locale === '' ? {} : {locale}),
  };
}

function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) {
    return null;
  }
  const status = (error as {status?: unknown}).status;
  return typeof status === 'number' ? status : null;
}

/**
 * Turns an API failure into guidance a reader can act on. 403/404/422 are the
 * statuses the template routes return; every other failure keeps the server's
 * or network layer's own message.
 */
export function describeTemplateError(error: unknown): string {
  const status = errorStatus(error);
  if (status === 403) {
    return 'You do not have access to this template. Ask a bucket owner for permission.';
  }
  if (status === 404) {
    return 'Template not found. It may have been unpublished or belong to another bucket.';
  }
  if (status === 422) {
    const detail =
      error instanceof Error && error.message.trim() !== ''
        ? error.message
        : 'The template could not be used as requested.';
    return `The template request was rejected: ${detail}`;
  }
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message;
  }
  return 'Something went wrong.';
}
