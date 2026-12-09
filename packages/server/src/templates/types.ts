/**
 * Shared template domain types.
 *
 * Everything here is JSON-serializable so it can travel through HTTP, the
 * publish script, and the requirements projection without translation.
 */

import type {PolicyReason} from './policy.js';
import type {TreeTemplateManifest} from './tree-manifest.js';

/** A string, or a map of the locales a template currently supports. */
export type LocalizedText = string | {en?: string; ar?: string};

export type TemplateBlockType =
  | 'heading'
  | 'paragraph'
  | 'bulleted-list'
  | 'numbered-list'
  | 'table';

export type TemplateBlock = {
  key: string;
  type: TemplateBlockType;
  /** Heading level, 1-6. Only valid for `heading`. */
  level?: number;
  label: LocalizedText;
  required: boolean;
  instructions?: LocalizedText;
  initialText?: LocalizedText;
  /** Only valid for list blocks. */
  initialItems?: string[];
  /** Required for table blocks. `initialRows` is schema 2 only. */
  table?: {columns: string[]; initialRows?: string[][]};
  /** Schema 2 only: key of the section this block belongs to. */
  section?: string;
  /** Schema 2 only: the block starts locked and needs an explicit unlock. */
  readonly?: boolean;
};

export type CheckKind =
  | 'block_present'
  | 'block_filled'
  | 'block_min_words'
  | 'table_min_rows'
  | 'table_required_cells';

/** A check is blocking unless it explicitly opts into advisory. */
export type CheckSeverity = 'blocking' | 'advisory';

export type TemplateCheck = {
  id: string;
  kind: CheckKind;
  /** The manifest block key the check applies to. */
  block: string;
  /** Required for `block_min_words` and `table_min_rows`. */
  min?: number;
  /** Required for `table_required_cells`. */
  columns?: string[];
  message: string;
  severity?: CheckSeverity;
};

export type TemplateApproval = {
  mode: 'single';
  role: 'reviewer';
};

/**
 * A capability as a template manifest declares it. Manifest authors spell the
 * write capability `edit`; `write` is canonical in a stored manifest. Both are
 * accepted and normalize to the same grants.
 */
export type TemplateCapability =
  | 'read'
  | 'comment'
  | 'edit'
  | 'write'
  | 'review';

/**
 * A capability after validation normalizes the declared set: implied
 * capabilities are added and manifest `edit` becomes `write`.
 */
export type TemplateGrantCapability = 'read' | 'comment' | 'write' | 'review';

/** One ordered document section in a schema-2 manifest. */
export type TemplateSection = {
  key: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  /** Named ACL roles allowed to unlock a readonly block in this section. */
  lockOverrideRoles?: string[];
};

/** One named role in a schema-2 manifest and the normalized capabilities. */
export type TemplateAclRole = {
  label: LocalizedText;
  sections: Record<string, TemplateGrantCapability[]>;
};

/** A pinned reference to a versioned workflow definition. */
export type TemplateWorkflowRef = {id: string; version: number};

type DocumentTemplateManifestBase = {
  id: string;
  version: string;
  /** Resolved to `en` by the validator when omitted. */
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  blocks: TemplateBlock[];
  checks: TemplateCheck[];
};

/** The canonical schema-1 document representation. */
export type Schema1DocumentTemplateManifest = DocumentTemplateManifestBase & {
  schema: 1;
  approval: TemplateApproval;
  workflow?: never;
  sections?: never;
  acl?: never;
};

/** The canonical schema-2 document representation. */
export type Schema2DocumentTemplateManifest = DocumentTemplateManifestBase & {
  schema: 2;
  workflow: TemplateWorkflowRef;
  sections: TemplateSection[];
  acl?: Record<string, TemplateAclRole>;
  approval?: never;
};

/** Schemas 1 and 2 are always document templates. */
export type DocumentTemplateManifest =
  | Schema1DocumentTemplateManifest
  | Schema2DocumentTemplateManifest;

/** Registry/storage identity spans documents and schema-3 tree blueprints. */
export type TemplateManifest = DocumentTemplateManifest | TreeTemplateManifest;

/** Defense in depth for stored rows entering a document-only workflow. */
export function assertDocumentTemplateManifest(
  manifest: TemplateManifest,
): DocumentTemplateManifest {
  if ('kind' in manifest && manifest.kind === 'tree') {
    throw new Error('Tree manifests are not document templates');
  }
  return manifest as DocumentTemplateManifest;
}

export type WorkflowAction = 'submit' | 'accept' | 'return' | 'reopen';

export type WorkflowTransition = {
  id: string;
  action: WorkflowAction;
  from: readonly DocumentStatus[];
  to: DocumentStatus;
};

/** A versioned workflow definition; `flowdoc/single-review` is the v1 built-in. */
export type WorkflowDefinition = {
  id: string;
  version: number;
  transitions: readonly WorkflowTransition[];
};

export type TemplateScope = 'bucket' | 'deployment';
export type TemplateStatus = 'draft' | 'published' | 'deprecated';

/** A row from the `templates` registry. */
export type TemplateRecord = {
  templateId: string;
  version: string;
  scope: TemplateScope;
  bucket: string | null;
  status: TemplateStatus;
  label: LocalizedText;
  manifest: TemplateManifest;
  manifestHash: string;
  /** Retained only for the not-yet-deleted schema-3 stack; v1 records omit it. */
  schemaVersion?: number;
  createdBy: string | null;
  createdAt: string;
  publishedAt: string | null;
};

/** A `document_blocks` row: a manifest position copied into an instance. */
export type TemplateBlockInstance = {
  blockId: string;
  positionKey: string;
  blockType: TemplateBlockType;
  ordinal: number;
  required: boolean;
  label: LocalizedText;
  instructions: LocalizedText | null;
  /** `null` for schema-1 instances (flat documents). */
  sectionKey: string | null;
  /** Copied from the manifest; the live lock state lives on the instance row. */
  readonly: boolean;
};

/** One ordered section copied from a schema-2 manifest into an instance. */
export type TemplateSectionInstance = {
  /** The manifest section key; the live node stores it as `sectionKey`. */
  key: string;
  ordinal: number;
  label: LocalizedText;
  instructions: LocalizedText | null;
  /** `null` when the section has no override list. */
  lockOverrideRoles: string[] | null;
};

export type ProjectedAsset = {
  id: string;
  sha256: string;
};

export type ProjectedAnchor = {
  anchorType: string;
  ref: string;
  label?: string;
  display?: string;
  pinnedVersion?: string;
};

/**
 * One ordered inline token. The digest binds this representation rather than
 * flattened text: a link URL, a format change on one run, or moving an image or
 * anchor within a paragraph must stale the approval.
 */
export type ProjectedInline =
  | {type: 'text'; text: string; format: string[]}
  | {type: 'linebreak'}
  | {type: 'tab'}
  | {
      type: 'link';
      href: string;
      title: string | null;
      children: ProjectedInline[];
    }
  | {type: 'image'; assetId: string}
  | {
      type: 'anchor';
      anchorType: string;
      ref: string;
      label: string;
      display: string;
    };

export type ProjectedListItem = {
  /** Nesting depth; 0 for a top-level item. */
  depth: number;
  /** Lexical's visual indent, which can differ from nesting depth. */
  indent: number;
  /** Check-list state, or null for bullet/numbered lists. */
  checked: boolean | null;
  inline: ProjectedInline[];
};

export type ProjectedTableCellAttrs = {
  colSpan: number;
  rowSpan: number;
  header: boolean;
};

export type ProjectedTable = {
  columns: string[];
  rows: string[][];
  /** Inline content of the header row, cell by cell. Always set by projection. */
  columnInline?: ProjectedInline[][];
  /** Inline content of each body row, cell by cell. Always set by projection. */
  rowInline?: ProjectedInline[][][];
  /** Structural cell attributes (spans/header) for the header row. */
  columnCellAttrs?: ProjectedTableCellAttrs[];
  /** Structural cell attributes (spans/header) for each body row. */
  rowCellAttrs?: ProjectedTableCellAttrs[][];
};

/** The canonical, reviewable shape of one live document block. */
export type BlockProjection = {
  blockId: string;
  type: string;
  attrs: Record<string, unknown>;
  text: string;
  format: string[];
  /** Ordered inline content for non-list, non-table blocks (always set). */
  inline?: ProjectedInline[];
  /** Ordered list items with depth/checked state (always set for lists). */
  listItems?: ProjectedListItem[] | null;
  table: ProjectedTable | null;
  assets: ProjectedAsset[];
  anchors: ProjectedAnchor[];
};

export type CheckStatus = 'pass' | 'fail' | 'skipped' | 'pending' | 'unknown';

/** A pinned built-in check implementation; the version is audit evidence. */
export type CheckDefinition = {
  kind: CheckKind;
  version: number;
};

export type CheckResult = {
  id: string;
  kind: CheckKind;
  /** The live block id the check applies to. */
  blockId: string;
  status: CheckStatus;
  message: string;
  severity: CheckSeverity;
  /** The registry implementation that produced this result; 0 when unknown. */
  checkVersion: number;
  /** Evaluator evidence the UI can expand; never a second source of truth. */
  details?: unknown;
  /** When the deterministic evaluator ran, in ISO-8601 form. */
  evaluatedAt: string;
};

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

/** A section review status derived from its blocks; never stored. */
export type SectionStatus =
  | 'draft'
  | 'in_review'
  | 'approved'
  | 'changes_requested';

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

export type RequirementBlock = {
  blockId: string;
  /** `null` for live blocks that are not tracked by the template. */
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
  /** The latest decision recorded for this block, with its reviewer reason. */
  latestSignoff: ReviewerSignoff | null;
  allowedActions: RequirementAction[];
  /**
   * The block's live section membership. `null` for a flat document or a
   * block outside a section.
   */
  sectionKey: string | null;
  /** Copied from the template; a protected block needs an explicit unlock. */
  readonly: boolean;
  /** The server-owned latest lock state; the event history is the audit. */
  locked: boolean;
  /** Whether the caller may unlock this block under the section policy. */
  canUnlock: boolean;
  /** The most recent lock/unlock audit event for this block, if any. */
  lastLockEvent: {
    action: 'lock' | 'unlock';
    actorName: string;
    reason: string | null;
    at: string;
  } | null;
  /**
   * A lock event happened after the latest acceptance. The content digest does
   * not include lock state, so this is the projection's signal that the
   * accepted document changed outside the digest.
   */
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
  /** The quoted text the comment is anchored to, when available. */
  quote?: string;
  /** The caller may mark or clear this thread's blocker. */
  canManageBlocking: boolean;
};

/** The reviewer-facing projection of one sign-off. */
export type ReviewerSignoff = {
  blockId: string;
  decision: SignoffDecision;
  reason: string | null;
  reviewerName: string;
  createdAt: string;
};

/** The reviewer-facing projection of one lifecycle event. */
export type ReviewerStatusEvent = {
  event: StatusEventType;
  reason: string | null;
  actorName: string;
  createdAt: string;
};

export type RequirementsProjection = {
  status: DocumentStatus;
  manifestDigest: string;
  /** `null` for a document that was not created from a template. */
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
  digestVersion: number;
  /**
   * Document-level policy hints and remediations. Per-block denials are
   * represented by absent actions plus `locked`/`canUnlock`, not repeated
   * here.
   */
  reasons: PolicyReason[];
  /** The most recent sign-off across all blocks, if any. */
  latestSignoff: ReviewerSignoff | null;
  /** The most recent lifecycle event, if any. */
  latestStatusEvent: ReviewerStatusEvent | null;
  allowedActions: RequirementAction[];
  /**
   * The caller may mark or clear comment blockers. This is the raw `review`
   * capability, independent of the self-approval action hints withheld from
   * the document author.
   */
  canManageBlockingComments: boolean;
};

export type SignoffDecision = 'approved' | 'changes_requested';

/** A `document_block_signoffs` row. History is append-only. */
export type Signoff = {
  id: string;
  documentId: string;
  blockId: string;
  stage: string;
  decision: SignoffDecision;
  reviewerId: string;
  reviewerName: string;
  contentDigest: string;
  templateVersion: string;
  reason: string | null;
  createdAt: string;
};

export type StatusEventType = 'submit' | 'accept' | 'return' | 'reopen';

/** A `document_status_events` row. */
export type StatusEvent = {
  id: string;
  documentId: string;
  event: StatusEventType;
  actorId: string;
  actorName: string;
  reason: string | null;
  manifestDigest: string;
  snapshot: Record<string, unknown> | null;
  createdAt: string;
  /** The workflow state the document moved from (FSM seam metadata). */
  fromState?: DocumentStatus | null;
  toState?: DocumentStatus | null;
  transitionId?: string | null;
  workflowId?: string | null;
  workflowVersion?: number | null;
  /** The guards actually evaluated, recorded as evidence, not authority. */
  guardResults?: Record<string, boolean> | null;
  /** Sanitized replay context; never contains tokens or secrets. */
  decisionContext?: Record<string, unknown> | null;
};

/**
 * A path-qualified manifest validation failure. `path` uses a JSONPath-like
 * `$.blocks[0].key` form so callers and publish scripts can point at a field.
 */
export class TemplateValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(path === '$' ? message : `${path}: ${message}`);
    this.name = 'TemplateValidationError';
    this.path = path;
  }
}
