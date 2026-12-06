import type {Hocuspocus} from '@hocuspocus/server';

import type {Actor} from '../auth.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {allBlockingChecksPass, evaluateChecks, isBlockFilled} from './checks.js';
import {
  blockDigest,
  manifestDigest,
  manifestDigestForDocument,
} from './digest.js';
import {projectDocument} from './projection.js';
import type {
  BlockStatus,
  DocumentStatus,
  LocalizedText,
  RequirementAction,
  RequirementBlock,
  RequirementComment,
  RequirementsProjection,
  ReviewerSignoff,
  ReviewerStatusEvent,
  Signoff,
  SignoffDecision,
  StatusEvent,
  StatusEventType,
  TemplateBlockInstance,
  TemplateManifest,
} from './types.js';
import {parseTemplateManifest} from './validate.js';

/** Capabilities the caller holds on the document; hints only, never enforcement. */
export type RequirementCapabilities = {
  write: boolean;
  /**
   * The caller's declared `review` capability. The projection withholds review
   * hints from the document author because self-approval is forbidden; the
   * action routes enforce the same rule independently.
   */
  review: boolean;
};

const READ_ONLY: RequirementCapabilities = {write: false, review: false};

export type GetRequirementsInput = {
  documentId: string;
  hocuspocus: Hocuspocus;
  actor: Actor;
  capabilities?: RequirementCapabilities;
};

type DocumentRow = {
  template_id: string | null;
  template_version: string | null;
  created_by: string | null;
  acceptance_invalidated_at: Date | string | null;
  digest_version: number;
};

type TemplateRow = {
  label: unknown;
  manifest: unknown;
};

type BlockRow = {
  block_id: string;
  position_key: string;
  block_type: string;
  ordinal: number;
  required: boolean;
  label: unknown;
  instructions: unknown | null;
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
    // The registry columns land with schema-2 instantiation; until then every
    // readable document is a flat schema-1 instance.
    sectionKey: null,
    readonly: false,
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
    createdAt: toIsoString(row.created_at),
  };
}

function toComment(row: CommentRow): RequirementComment {
  return {
    threadId: row.id,
    blockId: row.block_id,
    blocking: row.blocking,
    resolved: row.resolved,
    ...(row.quote === '' ? {} : {quote: row.quote}),
  };
}

function toReviewerSignoff(signoff: Signoff): ReviewerSignoff {
  return {
    blockId: signoff.blockId,
    decision: signoff.decision,
    reason: signoff.reason,
    reviewerName: signoff.reviewerName,
    createdAt: signoff.createdAt,
  };
}

function toReviewerStatusEvent(event: StatusEvent): ReviewerStatusEvent {
  return {
    event: event.event,
    reason: event.reason,
    actorName: event.actorName,
    createdAt: event.createdAt,
  };
}

function blockStatus(
  present: boolean,
  digest: string,
  signoff: Signoff | undefined,
): BlockStatus {
  if (signoff === undefined) {
    return 'draft';
  }
  if (!present || signoff.contentDigest !== digest) {
    return 'stale';
  }
  return signoff.decision === 'approved' ? 'approved' : 'changes_requested';
}

function blockActions(
  block: Pick<RequirementBlock, 'present' | 'tracked' | 'required'>,
  documentStatus: DocumentStatus,
  capabilities: RequirementCapabilities,
): RequirementAction[] {
  const actions: RequirementAction[] = [];
  if (block.present) {
    actions.push('open');
  }
  if (!block.present && block.tracked && block.required && capabilities.write) {
    actions.push('restore');
  }
  if (
    capabilities.review &&
    documentStatus === 'submitted' &&
    block.present &&
    block.tracked
  ) {
    actions.push('approve', 'request_changes');
  }
  return actions;
}

function documentActions(
  input: {
    status: DocumentStatus;
    submissionMet: boolean;
    acceptanceMet: boolean;
    comments: readonly RequirementComment[];
  },
  capabilities: RequirementCapabilities,
): RequirementAction[] {
  const actions: RequirementAction[] = [];
  if (
    capabilities.write &&
    input.submissionMet &&
    (input.status === 'draft' ||
      input.status === 'ready' ||
      input.status === 'returned' ||
      input.status === 'reopened')
  ) {
    actions.push('submit');
  }
  if (
    capabilities.review &&
    input.status === 'submitted' &&
    input.acceptanceMet
  ) {
    actions.push('accept');
  }
  if (capabilities.review && input.status === 'submitted') {
    actions.push('return');
  }
  if (capabilities.review && input.status === 'accepted') {
    actions.push('reopen');
  }
  return actions;
}

export type DeriveDocumentStatusInput = {
  manifestDigest: string;
  /** Every required block is present and filled. */
  requiredMet: boolean;
  /** requiredMet + blocking checks pass + no open blocking comment. */
  submissionMet: boolean;
  /** submissionMet + every required block approved at the current digest. */
  acceptanceMet: boolean;
  /** Oldest first, ordered by the monotonic lifecycle sequence. */
  events: readonly StatusEvent[];
  /** First observed post-accept mismatch; cleared by a new accept. */
  acceptanceInvalidatedAt?: string | null;
};

/**
 * Derive the document status with the spec's precedence:
 * reopened > returned > accepted > submitted > ready > draft.
 *
 * Reopened is sticky for display: a reopen after the latest accept, a first
 * observed digest mismatch after accept (recorded durably in
 * `acceptance_invalidated_at`), or a manifest digest that no longer matches
 * the latest accept keeps it reopened until the document re-enters review. The
 * durable mismatch survives an undo: reverting to the accepted bytes does not
 * silently restore `accepted` without a new accept. A new submit after the
 * reopen point restarts the review cycle (submitted). A new accept clears the
 * invalidation.
 *
 * A digest change after submit or return falls back to draft so the author
 * must resubmit; it is never silently `ready` again.
 */
export function deriveDocumentStatus(
  input: DeriveDocumentStatusInput,
): DocumentStatus {
  const lastIndexOf = (event: StatusEventType): number => {
    for (let index = input.events.length - 1; index >= 0; index -= 1) {
      if (input.events[index]?.event === event) {
        return index;
      }
    }
    return -1;
  };

  const lastAccept = lastIndexOf('accept');
  const lastReopen = lastIndexOf('reopen');

  if (lastAccept >= 0) {
    const accept = input.events[lastAccept]!;
    const invalidated =
      input.acceptanceInvalidatedAt !== undefined &&
      input.acceptanceInvalidatedAt !== null &&
      Date.parse(input.acceptanceInvalidatedAt) >
        Date.parse(accept.createdAt);
    if (invalidated || lastReopen > lastAccept || accept.manifestDigest !== input.manifestDigest) {
      const reopenPoint = Math.max(lastAccept, lastReopen);
      const resubmitted = lastIndexOf('submit') > reopenPoint;
      if (!resubmitted) {
        return 'reopened';
      }
      // A fresh submit re-enters review; fall through to the latest event.
    }
  }

  const latest = input.events.at(-1);
  if (latest !== undefined) {
    if (latest.event === 'return') {
      return latest.manifestDigest === input.manifestDigest
        ? 'returned'
        : 'draft';
    }
    if (latest.event === 'accept') {
      return latest.manifestDigest === input.manifestDigest &&
        input.acceptanceMet
        ? 'accepted'
        : 'draft';
    }
    if (latest.event === 'submit') {
      return latest.manifestDigest === input.manifestDigest &&
        input.requiredMet &&
        input.submissionMet
        ? 'submitted'
        : 'draft';
    }
  }

  return input.submissionMet ? 'ready' : 'draft';
}

async function loadDocument(documentId: string): Promise<DocumentRow> {
  const result = await pool.query<DocumentRow>(
    `SELECT template_id, template_version, created_by,
            acceptance_invalidated_at, digest_version
       FROM documents
      WHERE id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'Document not found', 'NoSuchKey');
  }
  return row;
}

/**
 * The checklist the UI renders, computed on demand from the pinned template,
 * the live projection, the append-only sign-offs and events, and the threads.
 */
export async function getRequirements({
  documentId,
  hocuspocus,
  actor,
  capabilities = READ_ONLY,
}: GetRequirementsInput): Promise<RequirementsProjection> {
  const document = await loadDocument(documentId);
  // Hints only: the author can never approve their own blocks, accept, return,
  // or reopen, so do not offer those actions even when they hold `review`.
  const effectiveCapabilities: RequirementCapabilities = {
    review: capabilities.review && actor.id !== document.created_by,
    write: capabilities.write,
  };
  const templateId = document.template_id;
  const templateVersion = document.template_version;

  let manifest: TemplateManifest | null = null;
  let templateLabel: LocalizedText = '';
  if ((templateId === null) !== (templateVersion === null)) {
    // A half-pinned identity cannot be evaluated; never silently drop checks.
    throw new Error(
      `Document ${documentId} has a partial template identity: id=${String(templateId)}, version=${String(templateVersion)}`,
    );
  }
  if (templateId !== null && templateVersion !== null) {
    const result = await pool.query<TemplateRow>(
      `SELECT label, manifest
         FROM templates
        WHERE template_id = $1 AND version = $2`,
      [templateId, templateVersion],
    );
    const row = result.rows[0];
    if (row === undefined) {
      // The document is pinned to a version that must exist. A controlled
      // error keeps a deleted/missing registry row from becoming a 500.
      throw new HttpError(
        409,
        `Pinned template ${templateId}@${templateVersion} is no longer available`,
        'TemplateUnavailable',
      );
    }
    manifest = parseTemplateManifest(row.manifest);
    templateLabel = row.label as LocalizedText;
  }

  if (manifest === null) {
    // No template means no reviewable projection at all. Return before
    // opening the live document; an untemplated document must not pay the
    // Hocuspocus cost just to show an empty checklist.
    return {
      status: 'draft',
      manifestDigest: manifestDigest('', '', []),
      template: null,
      summary: {
        requiredTotal: 0,
        requiredMet: 0,
        requiredApproved: 0,
        blockingComments: 0,
        submissionMet: false,
      },
      blocks: [],
      checks: [],
      comments: [],
      latestSignoff: null,
      latestStatusEvent: null,
      allowedActions: [],
      canManageBlockingComments: capabilities.review,
    };
  }

  const [blocksResult, assetsResult, signoffsResult, eventsResult, commentsResult] =
    await Promise.all([
      pool.query<BlockRow>(
        `SELECT block_id, position_key, block_type, ordinal, required, label,
                instructions
           FROM document_blocks
          WHERE document_id = $1
          ORDER BY ordinal ASC, block_id ASC`,
        [documentId],
      ),
      pool.query<AssetRow>(
        `SELECT id, sha256
           FROM document_assets
          WHERE document_id = $1
          ORDER BY id ASC`,
        [documentId],
      ),
      pool.query<SignoffRow>(
        `SELECT id, document_id, block_id, stage, decision, reviewer_id,
                reviewer_name, content_digest, template_version, reason,
                created_at
           FROM document_block_signoffs
          WHERE document_id = $1 AND stage = 'approval'
          ORDER BY seq ASC`,
        [documentId],
      ),
      pool.query<StatusEventRow>(
        `SELECT id, document_id, event, actor_id, actor_name, reason,
                manifest_digest, snapshot, created_at
           FROM document_status_events
          WHERE document_id = $1
          ORDER BY seq ASC`,
        [documentId],
      ),
      pool.query<CommentRow>(
        `SELECT id, block_id, blocking, resolved, quote
           FROM comment_threads
          WHERE document_id = $1
          ORDER BY created_at ASC, id ASC`,
        [documentId],
      ),
    ]);

  const instances = blocksResult.rows.map(toInstance);
  const assetHashes = new Map(
    assetsResult.rows.map((asset) => [asset.id, asset.sha256]),
  );
  const projections = await projectDocument(
    hocuspocus,
    documentId,
    assetHashes,
  );
  const digestVersion = Number(document.digest_version);
  if (digestVersion === 2 && projections.sections === null) {
    // The live tree is authoritative. A schema-2 document whose sections were
    // removed must surface a controlled error, not a 500 or a silent flat
    // digest that drops every block's section membership.
    throw new HttpError(
      409,
      'The live document no longer contains its section structure',
      'SectionStructureMissing',
    );
  }
  const projectionByBlockId = new Map(
    projections.blocks.map((projection) => [projection.blockId, projection]),
  );

  const digestByBlockId = new Map<string, string>();
  for (const projection of projections.blocks) {
    digestByBlockId.set(projection.blockId, blockDigest(projection));
  }
  const requiredByBlockId = new Map(
    instances.map((instance) => [instance.blockId, instance.required]),
  );
  const documentManifestDigest = manifestDigestForDocument({
    templateId: templateId ?? '',
    templateVersion: templateVersion ?? '',
    digestVersion,
    sections: projections.sections,
    blocks: projections.blocks,
    requiredByBlockId,
  });

  const latestSignoff = new Map<string, Signoff>();
  let latestSignoffRow: Signoff | null = null;
  for (const row of signoffsResult.rows) {
    const signoff = toSignoff(row);
    latestSignoff.set(signoff.blockId, signoff);
    latestSignoffRow = signoff;
  }

  const checks =
    manifest === null
      ? []
      : evaluateChecks(manifest, instances, projections.blocks);
  const comments = commentsResult.rows.map(toComment);
  const blockingComments = comments.filter(
    (comment) => comment.blocking && !comment.resolved,
  ).length;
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
    lastAccept.manifestDigest !== documentManifestDigest &&
    acceptanceInvalidatedAt === null
  ) {
    // Record the first observed post-accept mismatch. This is the durable
    // reopen signal: an undo back to the accepted bytes must not silently
    // restore `accepted` without a new reviewer accept.
    const invalidated = await pool.query<{
      acceptance_invalidated_at: Date | string | null;
    }>(
      `UPDATE documents
          SET acceptance_invalidated_at = now()
        WHERE id = $1 AND acceptance_invalidated_at IS NULL
        RETURNING acceptance_invalidated_at`,
      [documentId],
    );
    const value = invalidated.rows[0]?.acceptance_invalidated_at;
    if (value === undefined) {
      const current = await pool.query<{
        acceptance_invalidated_at: Date | string | null;
      }>(
        `SELECT acceptance_invalidated_at FROM documents WHERE id = $1`,
        [documentId],
      );
      const currentValue = current.rows[0]?.acceptance_invalidated_at;
      acceptanceInvalidatedAt =
        currentValue === undefined || currentValue === null
          ? null
          : toIsoString(currentValue);
    } else {
      acceptanceInvalidatedAt =
        value === null ? null : toIsoString(value);
    }
  }

  const registryBlockIds = new Set(instances.map((instance) => instance.blockId));
  const rows: RequirementBlock[] = instances.map((instance) => {
    const projection = projectionByBlockId.get(instance.blockId);
    const present = projection !== undefined;
    const digest = present ? digestByBlockId.get(instance.blockId)! : '';
    const status = blockStatus(
      present,
      digest,
      latestSignoff.get(instance.blockId),
    );
    const signoff = latestSignoff.get(instance.blockId);
    return {
      blockId: instance.blockId,
      key: instance.positionKey,
      label: instance.label,
      blockType: present ? projection.type : instance.blockType,
      required: instance.required,
      present,
      status,
      instructions: instance.instructions,
      digest,
      stale: status === 'stale',
      tracked: true,
      submissionMet:
        !instance.required || (present && isBlockFilled(projection)),
      latestSignoff: signoff === undefined ? null : toReviewerSignoff(signoff),
      allowedActions: [],
    };
  });

  for (const projection of projections.blocks) {
    if (registryBlockIds.has(projection.blockId)) {
      continue;
    }
    const digest = digestByBlockId.get(projection.blockId)!;
    rows.push({
      blockId: projection.blockId,
      key: null,
      label: '',
      blockType: projection.type,
      required: false,
      present: true,
      status: 'draft',
      instructions: null,
      digest,
      stale: false,
      tracked: false,
      submissionMet: true,
      latestSignoff: null,
      allowedActions: [],
    });
  }

  const requiredRows = rows.filter((row) => row.required);
  const requiredMet = requiredRows.filter(
    (row) => row.submissionMet,
  ).length;
  const requiredTotal = requiredRows.length;
  const requiredApproved = requiredRows.filter(
    (row) => row.status === 'approved',
  ).length;
  const submissionMet =
    requiredMet === requiredTotal &&
    allBlockingChecksPass(checks) &&
    blockingComments === 0;
  const acceptanceMet =
    submissionMet && requiredApproved === requiredTotal;

  const status = deriveDocumentStatus({
    manifestDigest: documentManifestDigest,
    requiredMet: requiredMet === requiredTotal,
    submissionMet,
    acceptanceMet,
    events,
    acceptanceInvalidatedAt,
  });

  for (const row of rows) {
    row.allowedActions = blockActions(row, status, effectiveCapabilities);
  }

  return {
    status,
    manifestDigest: documentManifestDigest,
    template: {
      id: templateId ?? '',
      version: templateVersion ?? '',
      label: templateLabel,
    },
    summary: {
      requiredTotal,
      requiredMet,
      requiredApproved,
      blockingComments,
      submissionMet,
    },
    blocks: rows,
    checks,
    comments,
    latestSignoff:
      latestSignoffRow === null ? null : toReviewerSignoff(latestSignoffRow),
    latestStatusEvent:
      events.length === 0
        ? null
        : toReviewerStatusEvent(events[events.length - 1]!),
    allowedActions: documentActions(
      {status, submissionMet, acceptanceMet, comments},
      effectiveCapabilities,
    ),
    // Blocking is a review assertion, not an approval, so the author keeps
    // this capability even though their review action hints are withheld.
    canManageBlockingComments: capabilities.review,
  };
}
