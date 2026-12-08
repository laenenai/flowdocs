import {randomUUID} from 'node:crypto';

import type {Hocuspocus} from '@hocuspocus/server';
import type {PoolClient} from 'pg';

import type {Actor} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {allBlockingChecksPass, evaluateChecks, isBlockFilled} from './checks.js';
import {blockDigest, manifestDigestForDocument} from './digest.js';
import {decideAction, type PolicyDecision} from './policy.js';
import {projectDocument, type ProjectedDocument} from './projection.js';
import {deriveDocumentStatus} from './requirements.js';
import type {
  BlockProjection,
  CheckResult,
  DocumentStatus,
  LocalizedText,
  RequirementComment,
  Signoff,
  SignoffDecision,
  StatusEvent,
  StatusEventType,
  TemplateBlockInstance,
  DocumentTemplateManifest,
  WorkflowDefinition,
} from './types.js';
import {assertDocumentTemplateManifest} from './types.js';
import {parsePinnedTemplateManifest} from './manifest.js';
import {
  assertTransition,
  workflowForDocument,
  type Transition,
} from './workflow.js';

/**
 * The write side of the review lifecycle.
 *
 * Every digest is recomputed from the live document; a client-supplied digest
 * is only an optimistic-concurrency token. Sign-offs and status events are
 * append-only, so "latest wins" is a read order, never an update. Acceptance
 * writes the snapshot and the event in one transaction.
 */

type Queryable = Pick<PoolClient, 'query'>;

type DocumentRow = {
  template_id: string | null;
  template_version: string | null;
  created_by: string | null;
  acceptance_invalidated_at: Date | string | null;
  digest_version: number;
  workflow_id: string | null;
  workflow_version: number | null;
};

type TemplateRow = {
  label: unknown;
  manifest: unknown;
  manifest_hash: string;
};

type BlockRow = {
  block_id: string;
  position_key: string;
  block_type: string;
  ordinal: number;
  required: boolean;
  label: unknown;
  instructions: unknown | null;
  section_key: string | null;
  readonly: boolean;
  locked: boolean;
};

type SectionRow = {
  section_key: string;
  ordinal: number;
  label: unknown;
  instructions: unknown | null;
  lock_override_roles: unknown | null;
};

type LockEventRow = {
  block_id: string;
  action: string;
  actor_id: string;
  actor_name: string;
  reason: string | null;
  created_at: Date | string;
};

type SignoffRow = {
  id: string;
  document_id: string;
  block_id: string;
  stage: string;
  decision: string;
  reviewer_id: string;
  reviewer_name: string;
  content_digest: string;
  template_version: string;
  reason: string | null;
  created_at: Date | string;
};

type StatusEventRow = {
  id: string;
  document_id: string;
  event: string;
  actor_id: string;
  actor_name: string;
  reason: string | null;
  manifest_digest: string;
  snapshot: unknown | null;
  from_state: string | null;
  to_state: string | null;
  transition_id: string | null;
  workflow_id: string | null;
  workflow_version: number | null;
  guard_results: unknown | null;
  decision_context: unknown | null;
  created_at: Date | string;
};

type CommentRow = {
  id: string;
  block_id: string | null;
  blocking: boolean;
  resolved: boolean;
  quote: string;
};

type AssetRow = {
  id: string;
  sha256: string;
};

type ReviewContext = {
  document: DocumentRow;
  templateId: string;
  templateVersion: string;
  manifest: DocumentTemplateManifest;
  /** The published manifest hash in force at accept time (policy hash). */
  manifestHash: string;
  workflow: WorkflowDefinition;
  digestVersion: number;
  instances: TemplateBlockInstance[];
  sections: SectionRow[];
  readonlyByBlockId: Map<string, boolean>;
  lockedByBlockId: Map<string, boolean>;
  latestLockEventByBlockId: Map<string, LockEventRow>;
  projections: BlockProjection[];
  digestByBlockId: Map<string, string>;
  requiredByBlockId: Map<string, boolean>;
  /** The live section for each projected block; `null` for flat documents. */
  sectionKeyByBlockId: Map<string, string | null>;
  latestSignoffs: Map<string, Signoff>;
  events: StatusEvent[];
  comments: RequirementComment[];
  blockingThreadIds: string[];
  checks: CheckResult[];
  manifestDigest: string;
  /** Every required block is present and filled and every blocking check passes. */
  submissionMet: boolean;
  acceptanceMet: boolean;
  status: DocumentStatus;
};

let activeHocuspocus: Hocuspocus | null = null;

/**
 * Bind the live collaboration server once at mount time. The service stays a
 * set of plain functions, matching the brief's signatures; tests bind their
 * own headless instance.
 */
export function setReviewHocuspocus(instance: Hocuspocus): void {
  activeHocuspocus = instance;
}

function hocuspocus(): Hocuspocus {
  if (activeHocuspocus === null) {
    throw new Error('Review service has not been bound to Hocuspocus');
  }
  return activeHocuspocus;
}

function toIsoString(value: Date | string): string {
  return new Date(value).toISOString();
}

function toInstance(row: BlockRow): TemplateBlockInstance {
  return {
    blockId: row.block_id,
    positionKey: row.position_key,
    blockType: row.block_type as TemplateBlockInstance['blockType'],
    ordinal: Number(row.ordinal),
    required: row.required,
    label: row.label as LocalizedText,
    instructions: (row.instructions as LocalizedText | null) ?? null,
    sectionKey: row.section_key,
    readonly: row.readonly,
  };
}

function toSignoff(row: SignoffRow): Signoff {
  return {
    id: row.id,
    documentId: row.document_id,
    blockId: row.block_id,
    stage: row.stage,
    decision: row.decision as SignoffDecision,
    reviewerId: row.reviewer_id,
    reviewerName: row.reviewer_name,
    contentDigest: row.content_digest,
    templateVersion: row.template_version,
    reason: row.reason,
    createdAt: toIsoString(row.created_at),
  };
}

function toStatusEvent(row: StatusEventRow): StatusEvent {
  return {
    id: row.id,
    documentId: row.document_id,
    event: row.event as StatusEventType,
    actorId: row.actor_id,
    actorName: row.actor_name,
    reason: row.reason,
    manifestDigest: row.manifest_digest,
    snapshot: (row.snapshot as Record<string, unknown> | null) ?? null,
    fromState: (row.from_state as DocumentStatus | null) ?? null,
    toState: (row.to_state as DocumentStatus | null) ?? null,
    transitionId: row.transition_id,
    workflowId: row.workflow_id,
    workflowVersion:
      row.workflow_version === null ? null : Number(row.workflow_version),
    guardResults:
      (row.guard_results as Record<string, boolean> | null) ?? null,
    decisionContext:
      (row.decision_context as Record<string, unknown> | null) ?? null,
    createdAt: toIsoString(row.created_at),
  };
}

/**
 * Named roles scoped to the pinned template only. The audit row never stores
 * the token, other templates' assignments, or any claim payload.
 */
function actorRolesFor(
  claims: AccessClaims | undefined,
  templateId: string,
): {base: string | null; named: string[]} {
  if (claims === undefined) {
    return {base: null, named: []};
  }
  const assigned = claims.templateRoles;
  const named =
    assigned !== undefined && Object.hasOwn(assigned, templateId)
      ? [...(assigned[templateId] ?? [])]
      : [];
  return {base: claims.role, named};
}

/**
 * The auditable, replayable context for one transition decision. It names the
 * versions that were in force and the actor's roles, never the token itself.
 */
function decisionContextFor(input: {
  templateId: string;
  templateVersion: string;
  workflow: WorkflowDefinition;
  digestVersion: number;
  claims: AccessClaims | undefined;
}): Record<string, unknown> {
  return {
    templateId: input.templateId,
    templateVersion: input.templateVersion,
    workflowId: input.workflow.id,
    workflowVersion: input.workflow.version,
    digestVersion: input.digestVersion,
    actorRoles: actorRolesFor(input.claims, input.templateId),
  };
}

function toComment(row: CommentRow): RequirementComment {
  return {
    threadId: row.id,
    blockId: row.block_id,
    blocking: row.blocking,
    resolved: row.resolved,
    ...(row.quote === '' ? {} : {quote: row.quote}),
    // The projection fills the per-caller hint; review writes never read it.
    canManageBlocking: false,
  };
}

function selfApproval(): HttpError {
  return new HttpError(
    403,
    'Authors cannot review their own document',
    'SelfApproval',
  );
}

function policyDenied(decision: PolicyDecision): HttpError {
  const reason = decision.reasons[0];
  return new HttpError(
    403,
    reason?.message ?? 'You cannot review this block.',
    reason?.code ?? 'ReviewDenied',
    {reasons: decision.reasons},
  );
}

function reasonRequired(): HttpError {
  return new HttpError(422, 'A reason is required', 'ReasonRequired');
}

function normalizedReason(reason: string | undefined): string | null {
  if (reason === undefined) {
    return null;
  }
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed;
}

function requireReason(reason: string | undefined): string {
  const normalized = normalizedReason(reason);
  if (normalized === null) {
    throw reasonRequired();
  }
  return normalized;
}

/**
 * Project the live document outside any database transaction. Hocuspocus I/O
 * can wait on a remote collaboration connection, so it must never happen while
 * this process holds a pooled client or a row lock.
 */
async function loadLiveProjection(
  documentId: string,
): Promise<ProjectedDocument | null> {
  const documentResult = await pool.query<DocumentRow>(
    `SELECT template_id, template_version, created_by,
            acceptance_invalidated_at, digest_version, workflow_id,
            workflow_version
       FROM documents
      WHERE id = $1`,
    [documentId],
  );
  const document = documentResult.rows[0];
  if (document === undefined) {
    throw new HttpError(404, 'Document not found', 'NoSuchKey');
  }
  const templateId = document.template_id;
  const templateVersion = document.template_version;
  if ((templateId === null) !== (templateVersion === null)) {
    throw new Error(
      `Document ${documentId} has a partial template identity: id=${String(templateId)}, version=${String(templateVersion)}`,
    );
  }
  if (templateId === null || templateVersion === null) {
    return null;
  }

  const assetsResult = await pool.query<AssetRow>(
    `SELECT id, sha256
       FROM document_assets
      WHERE document_id = $1
      ORDER BY id ASC`,
    [documentId],
  );
  const assetHashes = new Map(
    assetsResult.rows.map((asset) => [asset.id, asset.sha256]),
  );
  return projectDocument(hocuspocus(), documentId, assetHashes);
}

/**
 * Loads everything an action needs in one consistent read: the pinned template,
 * block registry, current sign-offs, events, and comments. Live projections are
 * computed by the caller before the transaction opens; the expected digest
 * still detects content that changes during that window.
 */
async function loadContext({
  documentId,
  client,
  projected,
}: {
  documentId: string;
  client?: Queryable;
  projected: ProjectedDocument | null;
}): Promise<ReviewContext> {
  const db = client ?? pool;
  const documentResult = await db.query<DocumentRow>(
    `SELECT template_id, template_version, created_by,
            acceptance_invalidated_at, digest_version, workflow_id,
            workflow_version
       FROM documents
      WHERE id = $1`,
    [documentId],
  );
  const document = documentResult.rows[0];
  if (document === undefined) {
    throw new HttpError(404, 'Document not found', 'NoSuchKey');
  }

  const templateId = document.template_id;
  const templateVersion = document.template_version;
  if ((templateId === null) !== (templateVersion === null)) {
    throw new Error(
      `Document ${documentId} has a partial template identity: id=${String(templateId)}, version=${String(templateVersion)}`,
    );
  }
  if (templateId === null || templateVersion === null) {
    throw new HttpError(
      409,
      'Document is not template-controlled',
      'NotTemplateControlled',
    );
  }
  if (projected === null) {
    throw new Error(`Live projection missing for templated document ${documentId}`);
  }
  const projections = projected.blocks;
  const digestVersion = Number(document.digest_version);
  if (digestVersion === 2 && projected.sections === null) {
    // Same boundary check as the read path: a schema-2 document with a flat
    // live tree stays reviewable only as a controlled 409.
    throw new HttpError(
      409,
      'The live document no longer contains its section structure',
      'SectionStructureMissing',
    );
  }

  const workflow = workflowForDocument(document, documentId);

  const templateResult = await db.query<TemplateRow>(
    `SELECT label, manifest, manifest_hash
       FROM templates
      WHERE template_id = $1 AND version = $2`,
    [templateId, templateVersion],
  );
  const blocksResult = await db.query<BlockRow>(
    `SELECT block_id, position_key, block_type, ordinal, required, label,
            instructions, section_key, readonly, locked
       FROM document_blocks
      WHERE document_id = $1
      ORDER BY ordinal ASC, block_id ASC`,
    [documentId],
  );
  const sectionsResult = await db.query<SectionRow>(
    `SELECT section_key, ordinal, label, instructions, lock_override_roles
       FROM document_sections
      WHERE document_id = $1
      ORDER BY ordinal ASC`,
    [documentId],
  );
  const lockEventsResult = await db.query<LockEventRow>(
    `SELECT DISTINCT ON (block_id)
            block_id, action, actor_id, actor_name, reason, created_at
       FROM document_block_lock_events
      WHERE document_id = $1
      ORDER BY block_id ASC, seq DESC`,
    [documentId],
  );
  const signoffsResult = await db.query<SignoffRow>(
    `SELECT id, document_id, block_id, stage, decision, reviewer_id,
            reviewer_name, content_digest, template_version, reason,
            created_at
       FROM document_block_signoffs
      WHERE document_id = $1 AND stage = 'approval'
      ORDER BY seq ASC`,
    [documentId],
  );
  const eventsResult = await db.query<StatusEventRow>(
    `SELECT id, document_id, event, actor_id, actor_name, reason,
            manifest_digest, snapshot, from_state, to_state, transition_id,
            workflow_id, workflow_version, guard_results, decision_context,
            created_at
       FROM document_status_events
      WHERE document_id = $1
      ORDER BY seq ASC`,
    [documentId],
  );
  const commentsResult = await db.query<CommentRow>(
    `SELECT id, block_id, blocking, resolved, quote
       FROM comment_threads
      WHERE document_id = $1
      ORDER BY created_at ASC, id ASC`,
    [documentId],
  );

  const templateRow = templateResult.rows[0];
  if (templateRow === undefined) {
    throw new HttpError(
      409,
      `Pinned template ${templateId}@${templateVersion} is no longer available`,
      'TemplateUnavailable',
    );
  }
  const manifest: DocumentTemplateManifest = assertDocumentTemplateManifest(
    parsePinnedTemplateManifest(templateRow.manifest),
  );

  const instances = blocksResult.rows.map(toInstance);
  const readonlyByBlockId = new Map(
    blocksResult.rows.map((row) => [row.block_id, row.readonly]),
  );
  const lockedByBlockId = new Map(
    blocksResult.rows.map((row) => [row.block_id, row.locked]),
  );
  const latestLockEventByBlockId = new Map<string, LockEventRow>();
  for (const row of lockEventsResult.rows) {
    latestLockEventByBlockId.set(row.block_id, row);
  }
  const projectionByBlockId = new Map(
    projections.map((projection) => [projection.blockId, projection]),
  );

  const sectionKeyByBlockId = new Map<string, string | null>();
  if (projected.sections === null) {
    for (const projection of projections) {
      sectionKeyByBlockId.set(projection.blockId, null);
    }
  } else {
    for (const section of projected.sections) {
      for (const block of section.blocks) {
        sectionKeyByBlockId.set(block.blockId, section.key);
      }
    }
    // A live block outside a section is still reviewable as root content.
    for (const projection of projections) {
      if (!sectionKeyByBlockId.has(projection.blockId)) {
        sectionKeyByBlockId.set(projection.blockId, null);
      }
    }
  }
  const digestByBlockId = new Map<string, string>();
  for (const projection of projections) {
    digestByBlockId.set(
      projection.blockId,
      blockDigest(
        projection,
        digestVersion === 2
          ? (sectionKeyByBlockId.get(projection.blockId) ?? null)
          : null,
      ),
    );
  }
  const requiredByBlockId = new Map(
    instances.map((instance) => [instance.blockId, instance.required]),
  );
  const currentManifestDigest = manifestDigestForDocument({
    templateId,
    templateVersion,
    digestVersion,
    sections: projected.sections,
    blocks: projections,
    requiredByBlockId,
  });

  const latestSignoffs = new Map<string, Signoff>();
  for (const row of signoffsResult.rows) {
    const signoff = toSignoff(row);
    latestSignoffs.set(signoff.blockId, signoff);
  }

  const checks = evaluateChecks(manifest, instances, projections);
  const comments = commentsResult.rows.map(toComment);
  const blockingThreadIds = comments
    .filter((comment) => comment.blocking && !comment.resolved)
    .map((comment) => comment.threadId);
  const events = eventsResult.rows.map(toStatusEvent);

  const lastAccept = [...events]
    .reverse()
    .find((event) => event.event === 'accept');
  let acceptanceInvalidatedAt =
    document.acceptance_invalidated_at === null ||
    document.acceptance_invalidated_at === undefined
      ? null
      : toIsoString(document.acceptance_invalidated_at);
  if (
    lastAccept !== undefined &&
    lastAccept.manifestDigest !== currentManifestDigest &&
    acceptanceInvalidatedAt === null
  ) {
    // Review writes share the same durable invalidation signal as the read
    // path: reverting to the accepted bytes must not restore acceptance.
    const invalidated = await db.query<{
      acceptance_invalidated_at: Date | string | null;
    }>(
      `UPDATE documents
          SET acceptance_invalidated_at = now()
        WHERE id = $1 AND acceptance_invalidated_at IS NULL
        RETURNING acceptance_invalidated_at`,
      [documentId],
    );
    const value = invalidated.rows[0]?.acceptance_invalidated_at;
    if (value !== undefined && value !== null) {
      acceptanceInvalidatedAt = toIsoString(value);
    }
  }

  const requiredMet = instances.every((instance) => {
    if (!instance.required) {
      return true;
    }
    const projection = projectionByBlockId.get(instance.blockId);
    return projection !== undefined && isBlockFilled(projection);
  });
  const submissionMet =
    requiredMet &&
    allBlockingChecksPass(checks) &&
    blockingThreadIds.length === 0;
  const acceptanceMet =
    submissionMet &&
    instances.every((instance) => {
      if (!instance.required) {
        return true;
      }
      const signoff = latestSignoffs.get(instance.blockId);
      const digest = digestByBlockId.get(instance.blockId);
      return (
        signoff !== undefined &&
        signoff.decision === 'approved' &&
        digest !== undefined &&
        signoff.contentDigest === digest
      );
    });

  const status = deriveDocumentStatus({
    manifestDigest: currentManifestDigest,
    requiredMet,
    submissionMet,
    acceptanceMet,
    events,
    acceptanceInvalidatedAt,
  });

  return {
    document,
    templateId,
    templateVersion,
    manifest,
    manifestHash: templateRow.manifest_hash,
    workflow,
    digestVersion,
    instances,
    sections: sectionsResult.rows,
    readonlyByBlockId,
    lockedByBlockId,
    latestLockEventByBlockId,
    projections,
    digestByBlockId,
    requiredByBlockId,
    sectionKeyByBlockId,
    latestSignoffs,
    events,
    comments,
    blockingThreadIds,
    checks,
    manifestDigest: currentManifestDigest,
    submissionMet,
    acceptanceMet,
    status,
  };
}

/**
 * Every review write takes the document row lock first, so the lock order is
 * documents -> comment_threads/signoffs/events. Comment blocking takes the
 * same lock, which makes acceptance observe any blocker that committed first.
 */
async function takeDocumentLock(
  client: Queryable,
  documentId: string,
): Promise<void> {
  await client.query(
    'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
    [documentId],
  );
}

async function withDocumentLock<T>(
  documentId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await takeDocumentLock(client, documentId);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function assertNotAuthor(context: ReviewContext, actor: Actor): void {
  if (context.document.created_by === actor.id) {
    throw selfApproval();
  }
}

/**
 * Block decisions are only meaningful while the document is in review. Reuse
 * the accept transition's state table so the built-in contract stays in one
 * place instead of a second hardcoded `'submitted'` string.
 */
function assertSubmitted(context: ReviewContext): void {
  assertTransition({
    workflow: context.workflow,
    action: 'accept',
    status: context.status,
  });
}

function failingSubmissionRows(context: ReviewContext): {
  blocks: Array<{blockId: string; key: string; reason: string}>;
  checks: CheckResult[];
  blockingComments: string[];
} {
  const projectionByBlockId = new Map(
    context.projections.map((projection) => [projection.blockId, projection]),
  );
  return {
    blocks: context.instances
      .filter((instance) => {
        if (!instance.required) {
          return false;
        }
        const projection = projectionByBlockId.get(instance.blockId);
        return projection === undefined || !isBlockFilled(projection);
      })
      .map((instance) => ({
        blockId: instance.blockId,
        key: instance.positionKey,
        reason:
          projectionByBlockId.get(instance.blockId) === undefined
            ? 'missing'
            : 'empty',
      })),
    checks: context.checks.filter(
      (check) => check.severity === 'blocking' && check.status !== 'pass',
    ),
    blockingComments: [...context.blockingThreadIds],
  };
}

function failingAcceptanceRows(context: ReviewContext): {
  blocks: Array<{blockId: string; key: string; reason: string}>;
  checks: CheckResult[];
  blockingComments: string[];
} {
  const submission = failingSubmissionRows(context);
  const missingApprovals = context.instances
    .filter((instance) => instance.required)
    .filter((instance) => {
      const signoff = context.latestSignoffs.get(instance.blockId);
      const digest = context.digestByBlockId.get(instance.blockId);
      return (
        signoff === undefined ||
        signoff.decision !== 'approved' ||
        digest === undefined ||
        signoff.contentDigest !== digest
      );
    })
    .map((instance) => ({
      blockId: instance.blockId,
      key: instance.positionKey,
      reason: 'not-approved',
    }));
  return {
    ...submission,
    blocks: [...submission.blocks, ...missingApprovals],
  };
}

function assertAcceptanceMet(context: ReviewContext): void {
  if (!context.acceptanceMet) {
    throw new HttpError(
      409,
      'Acceptance requirements are not met',
      'AcceptanceNotMet',
      failingAcceptanceRows(context),
    );
  }
}

function assertManifestDigest(
  context: ReviewContext,
  expectedManifestDigest: string,
): void {
  if (expectedManifestDigest !== context.manifestDigest) {
    throw new HttpError(
      409,
      'The document changed since it was loaded',
      'DocumentChanged',
    );
  }
}

async function insertSignoff(
  client: Queryable,
  {
    documentId,
    blockId,
    decision,
    actor,
    contentDigest,
    templateVersion,
    reason,
  }: {
    documentId: string;
    blockId: string;
    decision: SignoffDecision;
    actor: Actor;
    contentDigest: string;
    templateVersion: string;
    reason: string | null;
  },
): Promise<Signoff> {
  const result = await client.query<SignoffRow>(
    `INSERT INTO document_block_signoffs
       (id, document_id, block_id, stage, decision, reviewer_id,
        reviewer_name, content_digest, template_version, reason)
     VALUES ($1, $2, $3, 'approval', $4, $5, $6, $7, $8, $9)
     RETURNING id, document_id, block_id, stage, decision, reviewer_id,
               reviewer_name, content_digest, template_version, reason,
               created_at`,
    [
      randomUUID(),
      documentId,
      blockId,
      decision,
      actor.id,
      actor.name,
      contentDigest,
      templateVersion,
      reason,
    ],
  );
  return toSignoff(result.rows[0]!);
}

async function insertStatusEvent(
  client: Queryable,
  {
    documentId,
    event,
    actor,
    reason,
    digest,
    snapshot,
    transition,
    workflow,
    guardResults,
    decisionContext,
  }: {
    documentId: string;
    event: StatusEventType;
    actor: Actor;
    reason: string | null;
    digest: string;
    snapshot: Record<string, unknown> | null;
    transition: Transition;
    workflow: WorkflowDefinition;
    guardResults: Record<string, boolean>;
    decisionContext: Record<string, unknown>;
  },
): Promise<StatusEvent> {
  const result = await client.query<StatusEventRow>(
    `INSERT INTO document_status_events
       (id, document_id, event, actor_id, actor_name, reason,
        manifest_digest, snapshot, from_state, to_state, transition_id,
        workflow_id, workflow_version, guard_results, decision_context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12,
             $13, $14::jsonb, $15::jsonb)
     RETURNING id, document_id, event, actor_id, actor_name, reason,
               manifest_digest, snapshot, from_state, to_state, transition_id,
               workflow_id, workflow_version, guard_results, decision_context,
               created_at`,
    [
      randomUUID(),
      documentId,
      event,
      actor.id,
      actor.name,
      reason,
      digest,
      snapshot === null ? null : JSON.stringify(snapshot),
      transition.from,
      transition.to,
      transition.id,
      workflow.id,
      workflow.version,
      JSON.stringify(guardResults),
      JSON.stringify(decisionContext),
    ],
  );
  return toStatusEvent(result.rows[0]!);
}

export type RecordBlockDecisionInput = {
  documentId: string;
  blockId: string;
  decision: SignoffDecision;
  expectedDigest: string;
  actor: Actor;
  /** Verified claims; section review is resolved against the pinned manifest. */
  claims: AccessClaims;
  reason?: string;
};

/** Record the reviewer's current decision for one block. History is kept. */
export async function recordBlockDecision({
  documentId,
  blockId,
  decision,
  expectedDigest,
  actor,
  claims,
  reason,
}: RecordBlockDecisionInput): Promise<Signoff> {
  const requestedDecision: string = decision;
  if (
    requestedDecision !== 'approved' &&
    requestedDecision !== 'changes_requested'
  ) {
    throw new HttpError(
      422,
      'decision must be approved or changes_requested',
      'InvalidDecision',
    );
  }

  // The live projection is computed before the client is checked out; see the
  // content-change comment on `loadLiveProjection`.
  const projected = await loadLiveProjection(documentId);
  return withDocumentLock(documentId, async (client) => {
    const context = await loadContext({documentId, client, projected});
    assertNotAuthor(context, actor);

    if (!context.instances.some((instance) => instance.blockId === blockId)) {
      throw new HttpError(404, `Block not found: ${blockId}`, 'BlockNotFound');
    }

    // Section review is part of the policy contract: a named section reviewer
    // may approve only blocks in their live section, and the base-role floor
    // still applies. Self-approval is checked above and again by the resolver.
    const sectionKey = context.sectionKeyByBlockId.get(blockId) ?? null;
    const decisionResult = decideAction({
      claims,
      templateId: context.templateId,
      manifest: context.manifest,
      target: {
        kind: 'block',
        blockId,
        sectionKey,
        readonly: false,
        locked: false,
      },
      action: 'review',
      actorId: actor.id,
      createdBy: context.document.created_by,
    });
    if (!decisionResult.allow) {
      throw policyDenied(decisionResult);
    }

    assertSubmitted(context);

    const currentDigest = context.digestByBlockId.get(blockId);
    if (currentDigest === undefined || expectedDigest !== currentDigest) {
      throw new HttpError(
        409,
        'Block content changed since it was loaded',
        'BlockChanged',
      );
    }

    const normalized = normalizedReason(reason);
    if (decision === 'changes_requested' && normalized === null) {
      throw reasonRequired();
    }

    return insertSignoff(client, {
      documentId,
      blockId,
      decision,
      actor,
      contentDigest: currentDigest,
      templateVersion: context.templateVersion,
      reason: normalized,
    });
  });
}

export type SubmitDocumentInput = {
  documentId: string;
  expectedManifestDigest: string;
  actor: Actor;
  /** Verified claims, when the caller has them, for the audit context. */
  claims?: AccessClaims;
};

export async function submitDocument({
  documentId,
  expectedManifestDigest,
  actor,
  claims,
}: SubmitDocumentInput): Promise<StatusEvent> {
  const projected = await loadLiveProjection(documentId);
  return withDocumentLock(documentId, async (client) => {
    const context = await loadContext({documentId, client, projected});
    assertManifestDigest(context, expectedManifestDigest);

    if (!context.submissionMet) {
      throw new HttpError(
        409,
        'Submission requirements are not met',
        'RequirementsNotMet',
        failingSubmissionRows(context),
      );
    }
    const transition = assertTransition({
      workflow: context.workflow,
      action: 'submit',
      status: context.status,
    });

    return insertStatusEvent(client, {
      documentId,
      event: 'submit',
      actor,
      reason: null,
      digest: context.manifestDigest,
      snapshot: null,
      transition,
      workflow: context.workflow,
      guardResults: {manifestDigest: true, submissionMet: true},
      decisionContext: decisionContextFor({
        claims,
        digestVersion: context.digestVersion,
        templateId: context.templateId,
        templateVersion: context.templateVersion,
        workflow: context.workflow,
      }),
    });
  });
}

export type AcceptDocumentInput = {
  documentId: string;
  expectedManifestDigest: string;
  actor: Actor;
  reason?: string;
  /** Verified claims, when the caller has them, for the audit context. */
  claims?: AccessClaims;
};

export async function acceptDocument({
  documentId,
  expectedManifestDigest,
  actor,
  reason,
  claims,
}: AcceptDocumentInput): Promise<StatusEvent> {
  // Plain READ COMMITTED plus the document row lock: a blocker that commits
  // while accept waits is visible to the next statement after the lock is
  // granted, so accept cannot land with an open blocker. A REPEATABLE READ
  // snapshot would be taken before the lock wait and miss that commit.
  const projected = await loadLiveProjection(documentId);
  return withDocumentLock(documentId, async (client) => {
    const context = await loadContext({documentId, client, projected});
    // Status-first contract: an unsubmitted document is NotSubmitted even
    // when approvals happen to be missing or stale.
    assertNotAuthor(context, actor);
    assertTransition({
      workflow: context.workflow,
      action: 'accept',
      status: context.status,
    });
    assertManifestDigest(context, expectedManifestDigest);
    assertAcceptanceMet(context);

    // Re-verify immediately before the write. The document lock keeps comment
    // blockers stable across both loads.
    const verified = await loadContext({documentId, client, projected});
    assertNotAuthor(verified, actor);
    const transition = assertTransition({
      workflow: verified.workflow,
      action: 'accept',
      status: verified.status,
    });
    assertManifestDigest(verified, expectedManifestDigest);
    assertAcceptanceMet(verified);

    const snapshot = acceptanceSnapshot(
      verified,
      new Date().toISOString(),
    );
    const event = await insertStatusEvent(client, {
      documentId,
      event: 'accept',
      actor,
      reason: normalizedReason(reason),
      digest: verified.manifestDigest,
      snapshot,
      transition,
      workflow: verified.workflow,
      guardResults: {
        manifestDigest: true,
        submissionMet: true,
        acceptanceMet: true,
      },
      decisionContext: decisionContextFor({
        claims,
        digestVersion: verified.digestVersion,
        templateId: verified.templateId,
        templateVersion: verified.templateVersion,
        workflow: verified.workflow,
      }),
    });
    // A new accept pins the current bytes and clears the durable reopen signal.
    await client.query(
      `UPDATE documents
          SET acceptance_invalidated_at = NULL
        WHERE id = $1`,
      [documentId],
    );
    return event;
  });
}

export type ReturnDocumentInput = {
  documentId: string;
  expectedManifestDigest: string;
  actor: Actor;
  reason: string;
  /** Verified claims, when the caller has them, for the audit context. */
  claims?: AccessClaims;
};

export async function returnDocument({
  documentId,
  expectedManifestDigest,
  actor,
  reason,
  claims,
}: ReturnDocumentInput): Promise<StatusEvent> {
  const normalized = requireReason(reason);
  const projected = await loadLiveProjection(documentId);
  return withDocumentLock(documentId, async (client) => {
    const context = await loadContext({documentId, client, projected});
    assertNotAuthor(context, actor);
    assertManifestDigest(context, expectedManifestDigest);
    const transition = assertTransition({
      workflow: context.workflow,
      action: 'return',
      status: context.status,
    });

    return insertStatusEvent(client, {
      documentId,
      event: 'return',
      actor,
      reason: normalized,
      digest: context.manifestDigest,
      snapshot: null,
      transition,
      workflow: context.workflow,
      guardResults: {manifestDigest: true},
      decisionContext: decisionContextFor({
        claims,
        digestVersion: context.digestVersion,
        templateId: context.templateId,
        templateVersion: context.templateVersion,
        workflow: context.workflow,
      }),
    });
  });
}

export type RecordBlockingCommentReopenInput = {
  documentId: string;
  threadId: string;
  actor: Actor;
  reason?: string;
  /** Verified claims, when the caller has them, for the audit context. */
  claims?: AccessClaims;
};

/**
 * Marking a comment blocking after acceptance is itself a review assertion
 * that the document is no longer approved. The regular `reopenDocument` gate
 * rejects the document author, but the author is allowed to flag a blocker, so
 * the reopen event is appended directly with the acting reviewer's identity.
 *
 * The event is sticky: resolving the thread or clearing `blocking` never
 * removes it, and only a fresh submit + accept moves the document forward.
 */
export async function recordBlockingCommentReopen(
  client: PoolClient,
  {documentId, threadId, actor, reason, claims}: RecordBlockingCommentReopenInput,
): Promise<StatusEvent | null> {
  const latest = await client.query<StatusEventRow>(
    `SELECT id, document_id, event, actor_id, actor_name, reason,
            manifest_digest, snapshot, from_state, to_state, transition_id,
            workflow_id, workflow_version, guard_results, decision_context,
            created_at
       FROM document_status_events
      WHERE document_id = $1
      ORDER BY seq DESC
      LIMIT 1`,
    [documentId],
  );
  const latestEvent = latest.rows[0];
  if (latestEvent === undefined || latestEvent.event !== 'accept') {
    return null;
  }

  const documentResult = await client.query<
    {
      workflow_id: string | null;
      workflow_version: number | null;
      template_id: string | null;
      template_version: string | null;
      digest_version: number;
    }
  >(
    `SELECT template_id, template_version, workflow_id, workflow_version,
            digest_version
       FROM documents
      WHERE id = $1`,
    [documentId],
  );
  const document = documentResult.rows[0];
  if (document === undefined) {
    throw new HttpError(404, 'Document not found', 'NoSuchKey');
  }
  const workflow = workflowForDocument(document, documentId);
  const transition = assertTransition({
    workflow,
    action: 'reopen',
    status: 'accepted',
  });

  return insertStatusEvent(client, {
    documentId,
    event: 'reopen',
    actor,
    reason:
      normalizedReason(reason) ??
      `Blocking comment ${threadId} was opened after acceptance`,
    digest: latestEvent.manifest_digest,
    snapshot: null,
    transition,
    workflow,
    guardResults: {},
    decisionContext: decisionContextFor({
      claims,
      digestVersion: Number(document.digest_version),
      templateId: document.template_id ?? '',
      templateVersion: document.template_version ?? '',
      workflow,
    }),
  });
}

export type ReopenDocumentInput = {
  documentId: string;
  actor: Actor;
  reason: string;
  /** Verified claims, when the caller has them, for the audit context. */
  claims?: AccessClaims;
  /** Optional caller-owned transaction (used by comment blocking in Task 8). */
  client?: PoolClient;
};

export async function reopenDocument({
  documentId,
  actor,
  reason,
  claims,
  client,
}: ReopenDocumentInput): Promise<StatusEvent> {
  const normalized = requireReason(reason);
  // Project before either the caller-owned transaction or our own lock; the
  // digest check still rejects a document that changed in this window.
  const projected = await loadLiveProjection(documentId);
  const reopen = async (db: PoolClient): Promise<StatusEvent> => {
    const context = await loadContext({documentId, client: db, projected});
    assertNotAuthor(context, actor);
    const transition = assertTransition({
      workflow: context.workflow,
      action: 'reopen',
      status: context.status,
    });

    return insertStatusEvent(db, {
      documentId,
      event: 'reopen',
      actor,
      reason: normalized,
      digest: context.manifestDigest,
      snapshot: null,
      transition,
      workflow: context.workflow,
      guardResults: {},
      decisionContext: decisionContextFor({
        claims,
        digestVersion: context.digestVersion,
        templateId: context.templateId,
        templateVersion: context.templateVersion,
        workflow: context.workflow,
      }),
    });
  };

  if (client !== undefined) {
    await takeDocumentLock(client, documentId);
    return reopen(client);
  }
  return withDocumentLock(documentId, reopen);
}

/**
 * The acceptance evidence: the template identity and policy hash, the pinned
 * workflow and digest canonical form, the ordered block digests, the section
 * structure, the lock state (with the latest audit event), the sign-offs that
 * made acceptance possible, the open blockers, and the check results that were
 * evaluated. A later edit is detected by re-hashing, never by trusting this
 * row.
 */
function acceptanceSnapshot(
  context: ReviewContext,
  acceptedAt: string,
): Record<string, unknown> {
  const sectionBlocks = new Map<string, string[]>();
  for (const section of context.sections) {
    sectionBlocks.set(section.section_key, []);
  }
  for (const projection of context.projections) {
    const sectionKey = context.sectionKeyByBlockId.get(projection.blockId);
    if (sectionKey !== null && sectionKey !== undefined) {
      sectionBlocks.get(sectionKey)?.push(projection.blockId);
    }
  }
  const seenCheckKinds = new Set<string>();
  const checkVersions: Array<{kind: string; version: number}> = [];
  for (const check of context.checks) {
    if (seenCheckKinds.has(check.kind)) {
      continue;
    }
    seenCheckKinds.add(check.kind);
    checkVersions.push({kind: check.kind, version: check.checkVersion});
  }

  return {
    template: {
      id: context.templateId,
      version: context.templateVersion,
    },
    manifestDigest: context.manifestDigest,
    workflow: {
      id: context.workflow.id,
      version: context.workflow.version,
    },
    digestVersion: context.digestVersion,
    policyHash: context.manifestHash,
    checkVersions,
    sections: context.sections.map((section) => ({
      key: section.section_key,
      ordinal: Number(section.ordinal),
      blocks: sectionBlocks.get(section.section_key) ?? [],
    })),
    locks: context.instances
      .filter(
        (instance) =>
          context.readonlyByBlockId.get(instance.blockId) ?? instance.readonly,
      )
      .map((instance) => {
        const event = context.latestLockEventByBlockId.get(instance.blockId);
        return {
          blockId: instance.blockId,
          key: instance.positionKey,
          sectionKey:
            context.sectionKeyByBlockId.get(instance.blockId) ??
            instance.sectionKey,
          readonly: true,
          locked: context.lockedByBlockId.get(instance.blockId) ?? false,
          lastEvent:
            event === undefined
              ? null
              : {
                  action: event.action,
                  actorId: event.actor_id,
                  actorName: event.actor_name,
                  reason: event.reason,
                  createdAt: toIsoString(event.created_at),
                },
        };
      }),
    blocks: context.projections.map((projection) => ({
      blockId: projection.blockId,
      type: projection.type,
      required: context.requiredByBlockId.get(projection.blockId) ?? false,
      digest: context.digestByBlockId.get(projection.blockId)!,
    })),
    signoffs: context.instances
      .map((instance) => context.latestSignoffs.get(instance.blockId))
      .filter((signoff): signoff is Signoff => signoff !== undefined),
    blockingThreadIds: [...context.blockingThreadIds],
    checks: context.checks,
    acceptedAt,
  };
}
