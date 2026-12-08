/**
 * Protocol types shared by the showcase app's pages and API client.
 *
 * Shapes mirror the FlowDoc template and requirements projections the BFF
 * serves; nothing here performs I/O.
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

export type DocumentRole = 'viewer' | 'commenter' | 'editor' | 'owner';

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

/** The actions whose request body may carry a reviewer reason. */
export type ReasonRequestKind =
  | 'return'
  | 'reopen'
  | 'request_changes'
  | 'unlock';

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

export type ReviewStatusEvent = {
  id: string;
  documentId: string;
  event: 'submit' | 'accept' | 'return' | 'reopen';
  actorId: string;
  actorName: string;
  reason: string | null;
  manifestDigest: string;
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
