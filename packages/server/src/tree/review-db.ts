import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {operationalError} from '../observability.js';
import {resolveExactTemplateNodeCapabilities} from '../templates/exact-acl.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import type {
  TreeSectionType,
  TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import {HttpError} from '../types.js';
import {isReservedTreeOwner, type TreeClaims} from './claims.js';
import {blockContentDigest, sectionDigest} from './section-digest.js';
import {
  allBlockingChecksPass,
  evaluateSectionChecks,
  isBlockFilled,
} from './section-checks.js';
import {projectSectionBlocks} from './section-projection.js';
import type {
  TreeRequirementBlock,
  TreeReviewAction,
  TreeReviewEvent,
  TreeSectionRequirement,
  TreeSectionReviewState,
  TreeSignoff,
} from './review-types.js';
import type {TreeEventBus} from './event-bus.js';
import {treeChanged} from './events.js';
import {loadTreeRows, type Queryable} from './tree-db.js';
import {writeTreeStreamEvent} from './version-writer.js';
import {
  TREE_CAPABILITIES,
  type TreeCapability,
  type TreeNodeRow,
} from './types.js';

const ALL_CAPABILITIES: ReadonlySet<TreeCapability> = new Set(TREE_CAPABILITIES);

type TreeRow = {
  tree_version: string | number;
  bucket: string;
  template_id: string | null;
  template_version: string | null;
  template_manifest_hash: string | null;
  accepted_at: Date | string | null;
  acceptance_invalidated_at: Date | string | null;
  created_by: string | null;
};

type SignoffRow = {
  seq: string | number;
  node_id: string;
  decision: 'accept' | 'return' | 'reopen';
  digest: string;
  workflow_id: string;
  workflow_version: number;
  actor_id: string;
  actor_name: string;
  reason: string | null;
  created_at: Date | string;
};

type EventRow = {
  seq: string | number;
  node_ids: string[];
  transition: TreeReviewEvent['transition'];
  from_state: string | null;
  to_state: string | null;
  guard_results: unknown | null;
  decision_context: unknown | null;
  actor_id: string;
  actor_name: string;
  reason: string | null;
  created_at: Date | string;
};

/** Internal event record retaining the decision context (submission digest). */
export type ReviewEventRecord = TreeReviewEvent & {
  decisionContext: Record<string, unknown> | null;
};

/** Post-commit review/lock stream publisher. Rooms are not fenced. */
export type ReviewCommitDeps = {
  bus?: Pick<TreeEventBus, 'publish'>;
};

export type AfterCommit = (callback: () => void | Promise<void>) => void;

/** Publishes one review-only stream row after commit; failure is recoverable by catch-up. */
export async function publishReviewNotification(
  input: {
    documentId: string;
    treeVersion: number;
    eventSeq: number;
  },
  deps: ReviewCommitDeps | undefined,
): Promise<void> {
  if (deps?.bus === undefined) return;
  try {
    await deps.bus.publish({
      documentId: input.documentId,
      eventSeq: input.eventSeq,
      treeVersion: input.treeVersion,
      invalidateRooms: false,
    });
  } catch {
    operationalError('TreePublishFailed', '/api/documents/:id/tree');
  }
}

/** Appends one review-only stream row in the caller transaction. */
export async function recordReviewStreamEvent(
  client: PoolClient,
  tree: ReviewTree,
  actor: Actor,
  afterCommit: AfterCommit,
  deps: ReviewCommitDeps | undefined,
): Promise<void> {
  const written = await writeTreeStreamEvent(client, {
    documentId: tree.documentId,
    treeVersion: tree.treeVersion,
    event: treeChanged(tree.treeVersion),
    actor,
    reviewOnly: true,
  });
  afterCommit(async () => {
    await publishReviewNotification(
      {
        documentId: tree.documentId,
        treeVersion: tree.treeVersion,
        eventSeq: written.eventSeq,
      },
      deps,
    );
  });
}

export type ReviewTree = {
  documentId: string;
  treeVersion: number;
  bucket: string;
  createdBy: string | null;
  acceptedAt: string | null;
  acceptanceInvalidatedAt: string | null;
  pin: TreeTemplatePin;
  manifest: TreeTemplateManifest;
  rows: TreeNodeRow[];
  signoffs: TreeSignoff[];
  sectionEvents: ReviewEventRecord[];
  treeEvents: ReviewEventRecord[];
};

function toIsoString(value: Date | string): string {
  return new Date(value).toISOString();
}

function toSignoff(row: SignoffRow): TreeSignoff {
  return {
    seq: Number(row.seq),
    nodeId: row.node_id,
    decision: row.decision,
    digest: row.digest,
    workflowId: row.workflow_id,
    workflowVersion: Number(row.workflow_version),
    actorId: row.actor_id,
    actorName: row.actor_name,
    reason: row.reason,
    createdAt: toIsoString(row.created_at),
  };
}

const TREE_TRANSITIONS: ReadonlySet<TreeReviewEvent['transition']> = new Set([
  'tree_accept',
  'tree_return',
  'tree_reopen',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toEvent(row: EventRow): ReviewEventRecord {
  return {
    seq: Number(row.seq),
    nodeIds: row.node_ids ?? [],
    transition: row.transition,
    fromState: row.from_state,
    toState: row.to_state,
    actorId: row.actor_id,
    actorName: row.actor_name,
    reason: row.reason,
    createdAt: toIsoString(row.created_at),
    decisionContext: isRecord(row.decision_context)
      ? row.decision_context
      : null,
  };
}

function treeUnavailable(): HttpError {
  return new HttpError(
    409,
    'The pinned tree template is unavailable',
    'TreeTemplateUnavailable',
  );
}

export type ReviewEventInput = {
  documentId: string;
  nodeIds: string[];
  transition: TreeReviewEvent['transition'];
  fromState: string | null;
  toState: string | null;
  guardResults: Record<string, boolean>;
  decisionContext: Record<string, unknown> | null;
  actor: Actor;
  reason: string | null;
};

/** Appends one immutable lifecycle event on the caller's transaction. */
export async function appendReviewEvent(
  client: Queryable,
  input: ReviewEventInput,
): Promise<void> {
  await client.query(
    `INSERT INTO tree_review_events
       (tree_document_id, node_ids, transition, from_state, to_state,
        guard_results, decision_context, actor_id, actor_name, reason)
     VALUES ($1, $2::text[], $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10)`,
    [
      input.documentId,
      input.nodeIds,
      input.transition,
      input.fromState,
      input.toState,
      JSON.stringify(input.guardResults),
      input.decisionContext === null
        ? null
        : JSON.stringify(input.decisionContext),
      input.actor.id,
      input.actor.name,
      input.reason,
    ],
  );
}

/** Locks the tree row that serializes every review and structural write. */
export async function lockTree(
  client: Queryable,
  documentId: string,
): Promise<void> {
  const locked = await client.query(
    `SELECT 1 FROM document_trees WHERE document_id = $1 FOR UPDATE`,
    [documentId],
  );
  if ((locked.rowCount ?? 0) === 0) {
    throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  }
}

/**
 * Loads the pinned tree, its nodes/blocks, and the append-only review evidence
 * under the caller's transaction client. Pass `forUpdate` only when the caller
 * has not already taken the tree lock.
 */
export async function loadReviewTree(
  db: Queryable,
  documentId: string,
  options: {forUpdate?: boolean} = {},
): Promise<ReviewTree> {
  const result = await db.query<TreeRow>(
    `SELECT t.tree_version, d.bucket, t.template_id, t.template_version,
            t.template_manifest_hash, t.accepted_at,
            t.acceptance_invalidated_at, d.created_by
       FROM document_trees t
       JOIN documents d ON d.id = t.document_id
      WHERE t.document_id = $1
      ${options.forUpdate === true ? 'FOR UPDATE OF t' : ''}`,
    [documentId],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  }
  if (
    row.template_id === null ||
    row.template_version === null ||
    row.template_manifest_hash === null
  ) {
    throw treeUnavailable();
  }
  const pin: TreeTemplatePin = {
    id: row.template_id,
    version: row.template_version,
    manifestHash: row.template_manifest_hash,
  };
  const {loadExactTreeTemplate} = await import('../templates/tree-loader.js');
  let manifest: TreeTemplateManifest;
  try {
    manifest = (
      await loadExactTreeTemplate({
        pin,
        bucket: row.bucket,
        db,
        selection: 'existing-pin',
      })
    ).manifest;
  } catch {
    throw treeUnavailable();
  }

  const rows = await loadTreeRows(documentId, db);
  const signoffs = await db.query<SignoffRow>(
    `SELECT seq, node_id, decision, digest, workflow_id, workflow_version,
            actor_id, actor_name, reason, created_at
       FROM tree_section_signoffs
      WHERE tree_document_id = $1
      ORDER BY seq ASC`,
    [documentId],
  );
  const events = await db.query<EventRow>(
    `SELECT seq, node_ids, transition, from_state, to_state, guard_results,
            decision_context, actor_id, actor_name, reason, created_at
       FROM tree_review_events
      WHERE tree_document_id = $1
      ORDER BY seq ASC`,
    [documentId],
  );

  const mappedEvents = events.rows.map(toEvent);
  return {
    documentId,
    treeVersion: Number(row.tree_version),
    bucket: row.bucket,
    createdBy: row.created_by,
    acceptedAt: row.accepted_at === null ? null : toIsoString(row.accepted_at),
    acceptanceInvalidatedAt:
      row.acceptance_invalidated_at === null
        ? null
        : toIsoString(row.acceptance_invalidated_at),
    pin,
    manifest,
    rows,
    signoffs: signoffs.rows.map(toSignoff),
    sectionEvents: mappedEvents.filter(
      (event) => !TREE_TRANSITIONS.has(event.transition),
    ),
    treeEvents: mappedEvents.filter((event) =>
      TREE_TRANSITIONS.has(event.transition),
    ),
  };
}

/**
 * The section lifecycle. A `changed` event after an accept (or a reopen) is
 * sticky until a later submit; an accept whose digest differs from the
 * current digest is `changed`.
 */
export function deriveSectionState(input: {
  events: readonly (TreeReviewEvent & {
    decisionContext?: Record<string, unknown> | null;
  })[];
  signoffs: readonly TreeSignoff[];
  currentDigest: string;
  /** The workflow in force now; a different accepted workflow is stale. */
  workflow?: {id: string; version: number} | null;
}): TreeSectionReviewState {
  const acceptSignoffs = input.signoffs.filter(
    (signoff) => signoff.decision === 'accept',
  );
  let acceptIndex = 0;
  let state: TreeSectionReviewState = 'draft';
  let stickyChanged = false;

  for (const event of input.events) {
    switch (event.transition) {
      case 'submit':
        state = 'submitted';
        stickyChanged = false;
        break;
      case 'accept': {
        const signoff = acceptSignoffs[acceptIndex];
        acceptIndex += 1;
        const workflowMatches =
          input.workflow === undefined
            ? true
            : input.workflow !== null &&
              signoff !== undefined &&
              signoff.workflowId === input.workflow.id &&
              signoff.workflowVersion === input.workflow.version;
        if (stickyChanged) {
          state = 'changed';
        } else {
          state =
            signoff !== undefined &&
            signoff.digest === input.currentDigest &&
            workflowMatches
              ? 'accepted'
              : 'changed';
        }
        break;
      }
      case 'return':
        state = 'returned';
        break;
      case 'reopen':
        state = 'changed';
        stickyChanged = true;
        break;
      case 'changed':
        state = 'changed';
        stickyChanged = true;
        break;
      default:
        break;
    }
  }
  return state;
}

/** The latest immutable submission and the digest it was submitted at. */
export function latestSubmission(
  tree: ReviewTree,
  nodeId: string,
): {actorId: string; digest: string | null} | null {
  const event = tree.sectionEvents
    .filter(
      (candidate) =>
        candidate.transition === 'submit' &&
        candidate.nodeIds.includes(nodeId),
    )
    .at(-1);
  if (event === undefined) return null;
  const value = event.decisionContext?.digest;
  return {
    actorId: event.actorId,
    digest: typeof value === 'string' && value !== '' ? value : null,
  };
}

function eventsForNode(
  tree: ReviewTree,
  nodeId: string,
): TreeReviewEvent[] {
  return tree.sectionEvents.filter((event) => event.nodeIds.includes(nodeId));
}

function signoffsForNode(tree: ReviewTree, nodeId: string): TreeSignoff[] {
  return tree.signoffs.filter((signoff) => signoff.nodeId === nodeId);
}

/** Whether the caller holds a section override role by base or bound-node grant. */
export function hasLockOverrideRole(
  claims: TreeClaims,
  nodeId: string,
  sectionType: TreeSectionType,
): boolean {
  const roles = new Set<string>([claims.role]);
  for (const role of claims.nodeRoles?.[nodeId] ?? []) roles.add(role);
  return (
    sectionType.lockOverrideRoles?.some((role) => roles.has(role)) ?? false
  );
}

function sectionTypeOf(
  tree: ReviewTree,
  node: TreeNodeRow,
): TreeSectionType {
  if (node.sectionTypeKey === null || node.sectionTypeKey === undefined) {
    throw new HttpError(
      409,
      'Pinned tree node provenance is incomplete',
      'TreeTemplateUnavailable',
    );
  }
  const sectionType = tree.manifest.sectionTypes[node.sectionTypeKey];
  if (sectionType === undefined) {
    throw new HttpError(
      409,
      `Section type ${node.sectionTypeKey} is not declared by the pinned template`,
      'TreeTemplateUnavailable',
    );
  }
  return sectionType;
}

function allowedActionsFor(input: {
  state: TreeSectionReviewState;
  review: TreeSectionType['review'];
  requiredMet: boolean;
  blockingChecksPass: boolean;
  contentDocumentId: string | null;
  canWrite: boolean;
  canReview: boolean;
  selfApproval: boolean;
}): TreeReviewAction[] {
  const actions: TreeReviewAction[] = [];
  if (input.contentDocumentId !== null) actions.push('open');
  if (input.review === 'none') return actions;

  if (
    input.canWrite &&
    input.requiredMet &&
    input.blockingChecksPass &&
    (input.state === 'draft' ||
      input.state === 'returned' ||
      input.state === 'changed')
  ) {
    actions.push('submit');
  }
  if (input.state === 'submitted' && input.canReview) {
    if (!input.selfApproval) actions.push('accept');
    actions.push('return');
  }
  if (input.state === 'accepted' && input.canReview) {
    actions.push('reopen');
  }
  return actions;
}

export type SectionAccess = {claims: TreeClaims; actor: Actor};

/** Builds the per-section review requirement from the locked tree context. */
export async function loadSectionRequirement(
  tree: ReviewTree,
  nodeId: string,
  access?: SectionAccess,
  options?: {contentState?: Uint8Array; sectionAuthor?: string | null},
): Promise<TreeSectionRequirement> {
  const node = tree.rows.find((row) => row.id === nodeId);
  if (node === undefined) {
    throw new HttpError(404, `Section not found: ${nodeId}`, 'TreeSectionNotFound');
  }
  const sectionType = sectionTypeOf(tree, node);
  const projections =
    node.contentDocumentId === null
      ? new Map()
      : await projectSectionBlocks({
          contentDocumentId: node.contentDocumentId,
          blocks: node.blocks,
          ...(options?.contentState === undefined
            ? {}
            : {state: options.contentState}),
        });

  const content = [...projections.values()];
  const workflow = tree.manifest.workflow ?? null;
  const digest = sectionDigest({
    label: node.label,
    workflow,
    blocks: node.blocks.map((block) => ({
      blockKey: block.blockKey,
      ordinal: block.ordinal,
      required: block.required,
      readonly: block.readonly,
      locked: block.locked,
    })),
    content,
  });
  const checks = evaluateSectionChecks({
    checks: sectionType.checks ?? [],
    blocks: node.blocks,
    projections,
  });
  const events = eventsForNode(tree, nodeId);
  const signoffs = signoffsForNode(tree, nodeId);
  const state = deriveSectionState({
    events,
    signoffs,
    currentDigest: digest,
    workflow,
  });
  const requiredMet = node.blocks
    .filter((block) => block.required)
    .every((block) => {
      const projection = projections.get(block.blockId);
      return projection !== undefined && isBlockFilled(projection);
    });
  const blockingChecksPass = allBlockingChecksPass(checks);
  const capabilities =
    access === undefined
      ? null
      : resolveNodeCapabilities(tree, nodeId, access.claims);
  const roleCanOverrideLock =
    access !== undefined &&
    hasLockOverrideRole(access.claims, nodeId, sectionType);
  const mayUnlockLock =
    capabilities?.has('manage_tree') === true || roleCanOverrideLock;
  const blocks: TreeRequirementBlock[] = node.blocks.map((block) => {
    const projection = projections.get(block.blockId);
    return {
      blockId: block.blockId,
      blockKey: block.blockKey,
      label: block.label,
      blockType: projection?.type ?? block.blockType,
      required: block.required,
      present: projection !== undefined,
      readonly: block.readonly,
      locked: block.locked,
      canUnlock: block.readonly && mayUnlockLock,
      digest: projection === undefined ? '' : blockContentDigest(projection),
      checks: checks.filter((check) => check.blockId === block.blockId),
    };
  });

  const submission = latestSubmission(tree, nodeId);
  const selfApproval =
    access !== undefined &&
    (submission?.actorId === access.actor.id ||
      (options?.sectionAuthor !== undefined &&
        options.sectionAuthor !== null &&
        options.sectionAuthor === access.actor.id));
  const actions = allowedActionsFor({
    state,
    review: sectionType.review,
    requiredMet,
    blockingChecksPass,
    contentDocumentId: node.contentDocumentId,
    canWrite: capabilities?.has('edit') ?? false,
    canReview: capabilities?.has('review') ?? false,
    selfApproval,
  });
  if (
    capabilities?.has('edit') === true &&
    blocks.some((block) => block.readonly && !block.locked)
  ) {
    actions.push('lock');
  }
  if (blocks.some((block) => block.readonly && block.locked && block.canUnlock)) {
    actions.push('unlock');
  }

  return {
    nodeId,
    label: node.label,
    sectionTypeKey: node.sectionTypeKey!,
    review: sectionType.review,
    state,
    digest,
    blocks,
    checks,
    latestSignoff: signoffs.at(-1) ?? null,
    allowedActions: actions,
    requiredMet,
    blockingChecksPass,
  };
}

/** Effective literal capabilities for one node, including ancestor bounds. */
export function resolveNodeCapabilities(
  tree: ReviewTree,
  nodeId: string,
  claims: TreeClaims,
): Set<TreeCapability> {
  if (isReservedTreeOwner(claims)) return new Set(ALL_CAPABILITIES);
  const byId = new Map(tree.rows.map((row) => [row.id, row]));
  const path: TreeNodeRow[] = [];
  let current = byId.get(nodeId);
  const seen = new Set<string>();
  while (current !== undefined) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    path.unshift(current);
    current =
      current.parentId === null ? undefined : byId.get(current.parentId);
  }
  let parentCapabilities: ReadonlySet<TreeCapability> = ALL_CAPABILITIES;
  let capabilities: ReadonlySet<TreeCapability> = ALL_CAPABILITIES;
  for (let index = 0; index < path.length; index += 1) {
    const row = path[index]!;
    capabilities = resolveExactTemplateNodeCapabilities({
      claims,
      nodeId: row.id,
      nodeAcl: row.acl,
      parentCapabilities,
      ancestorPredicate: index < path.length - 1,
    });
    parentCapabilities = capabilities;
  }
  return new Set(capabilities);
}

/** Structural `manage_tree` authority is resolved at the tree root. */
export function resolveTreeCapabilities(
  tree: ReviewTree,
  claims: TreeClaims,
): Set<TreeCapability> {
  const root = tree.rows.find((row) => row.parentId === null);
  if (root === undefined) {
    throw new HttpError(409, 'Tree has no root', 'TreeNotFound');
  }
  return resolveNodeCapabilities(tree, root.id, claims);
}

async function sectionAuthorWith(
  db: Queryable,
  documentId: string,
  nodeId: string,
): Promise<string | null> {
  const node = await db.query<{content_document_id: string | null}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = $1 AND id = $2`,
    [documentId, nodeId],
  );
  const contentDocumentId = node.rows[0]?.content_document_id ?? null;
  if (contentDocumentId === null) return null;
  const version = await db.query<{actor_id: string}>(
    `SELECT actor_id FROM document_versions
      WHERE document_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [contentDocumentId],
  );
  if (version.rows[0] !== undefined) return version.rows[0].actor_id;
  const document = await db.query<{created_by: string | null}>(
    `SELECT created_by FROM documents WHERE id = $1`,
    [contentDocumentId],
  );
  return document.rows[0]?.created_by ?? null;
}

/**
 * The latest editor of the section's content document, falling back to the
 * document creator. `document_versions` records the actor as `actor_id`.
 */
export async function loadSectionAuthorWith(
  db: Queryable,
  documentId: string,
  nodeId: string,
): Promise<string | null> {
  return sectionAuthorWith(db, documentId, nodeId);
}

export async function loadSectionAuthor(
  documentId: string,
  nodeId: string,
): Promise<string | null> {
  return loadSectionAuthorWith(pool, documentId, nodeId);
}

export {sectionAuthorWith};

/** Runs `work` inside one transaction holding the tree row lock. */
export async function withTreeLock<T>(
  documentId: string,
  work: (
    client: PoolClient,
    tree: ReviewTree,
    afterCommit: AfterCommit,
  ) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  const callbacks: Array<() => void | Promise<void>> = [];
  try {
    await client.query('BEGIN');
    await lockTree(client, documentId);
    const tree = await loadReviewTree(client, documentId);
    const result = await work(client, tree, (callback) => {
      callbacks.push(callback);
    });
    await client.query('COMMIT');
    for (const callback of callbacks) {
      try {
        await callback();
      } catch {
        // The durable row is already committed; SSE catch-up will deliver it.
        operationalError('TreePublishFailed', '/api/documents/:id/tree');
      }
    }
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

type PendingInvalidationRow = {
  id: string;
  tree_document_id: string;
  node_id: string;
  actor_id: string;
  actor_name: string;
  section_digest: string;
};

/**
 * Mandatory transactional outbox write for a changed section content
 * document. Called inside the content store transaction, before COMMIT, so the
 * evidence can never lag the bytes. It deliberately takes no tree row lock;
 * the drain path serializes under the tree lock later.
 */
export async function enqueueContentInvalidation(
  client: PoolClient,
  input: {
    contentDocumentId: string;
    state: Uint8Array;
    actor: Actor;
  },
): Promise<{treeId: string; nodeId: string; digest: string} | null> {
  const resolved = await client.query<{
    tree_document_id: string;
    node_id: string;
    pinned: boolean;
  }>(
    `SELECT c.tree_document_id, n.id AS node_id,
            t.template_id IS NOT NULL AS pinned
       FROM document_tree_content c
       JOIN document_trees t ON t.document_id = c.tree_document_id
       JOIN document_nodes n
         ON n.content_document_id = c.content_document_id
        AND n.document_id = c.tree_document_id
      WHERE c.content_document_id = $1
      LIMIT 1`,
    [input.contentDocumentId],
  );
  const target = resolved.rows[0];
  if (target === undefined) return null;
  // Unpinned/legacy trees have no schema-1 review state to invalidate. Their
  // content (and structural SSE) path stays exactly as before this outbox.
  if (!target.pinned) return null;
  const tree = await loadReviewTree(client, target.tree_document_id);
  const requirement = await loadSectionRequirement(tree, target.node_id, undefined, {
    contentState: input.state,
  });
  await client.query(
    `INSERT INTO tree_content_invalidations
       (id, content_document_id, tree_document_id, node_id, actor_id,
        actor_name, section_digest)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (content_document_id, section_digest)
       WHERE processed_at IS NULL
       DO NOTHING`,
    [
      randomUUID(),
      input.contentDocumentId,
      target.tree_document_id,
      target.node_id,
      input.actor.id,
      input.actor.name,
      requirement.digest,
    ],
  );
  return {
    treeId: target.tree_document_id,
    nodeId: target.node_id,
    digest: requirement.digest,
  };
}

/**
 * Applies pending content invalidation evidence while the tree row lock is
 * held. A row is compared to the latest accept digest captured at edit time,
 * so edit-then-undo cannot resurrect acceptance. Processing is idempotent and
 * marks each row processed only after its `changed` evidence/invalidation has
 * been written in this same transaction.
 */
export async function drainPendingContentInvalidations(
  client: PoolClient,
  tree: ReviewTree,
  afterCommit: AfterCommit,
  deps?: ReviewCommitDeps,
): Promise<boolean> {
  const pending = await client.query<PendingInvalidationRow>(
    `SELECT id, tree_document_id, node_id, actor_id, actor_name, section_digest
       FROM tree_content_invalidations
      WHERE tree_document_id = $1 AND processed_at IS NULL
      ORDER BY created_at ASC, id ASC
      FOR UPDATE`,
    [tree.documentId],
  );
  if (pending.rows.length === 0) return false;
  const {invalidateSectionAcceptance, invalidateTreeAcceptance} = await import(
    './review-invalidation.js'
  );
  let changedBy: Actor | null = null;
  for (const row of pending.rows) {
    const latestAccept = tree.signoffs
      .filter(
        (signoff) =>
          signoff.nodeId === row.node_id && signoff.decision === 'accept',
      )
      .at(-1);
    if (
      latestAccept !== undefined &&
      latestAccept.digest !== row.section_digest
    ) {
      const actor: Actor = {
        id: row.actor_id,
        name: row.actor_name,
      };
      const appended = await invalidateSectionAcceptance(client, {
        documentId: tree.documentId,
        nodeId: row.node_id,
        actor,
        reason: 'Section content changed',
      });
      await invalidateTreeAcceptance(client, {
        documentId: tree.documentId,
        actor,
        reason: 'Section content changed',
        nodeIds: [row.node_id],
      });
      if (appended) changedBy = actor;
    }
    await client.query(
      `UPDATE tree_content_invalidations
          SET processed_at = now(), attempts = attempts + 1, last_error = NULL
        WHERE id = $1`,
      [row.id],
    );
  }
  if (changedBy === null) return true;
  const written = await writeTreeStreamEvent(client, {
    documentId: tree.documentId,
    treeVersion: tree.treeVersion,
    event: treeChanged(tree.treeVersion),
    actor: changedBy,
    reviewOnly: true,
  });
  afterCommit(async () => {
    await publishReviewNotification(
      {
        documentId: tree.documentId,
        treeVersion: tree.treeVersion,
        eventSeq: written.eventSeq,
      },
      deps,
    );
  });
  return true;
}

/** Fails closed when an invalidation was committed after a pre-drain. */
export async function assertNoPendingContentInvalidations(
  client: PoolClient,
  documentId: string,
): Promise<void> {
  const pending = await client.query(
    `SELECT 1 FROM tree_content_invalidations
      WHERE tree_document_id = $1 AND processed_at IS NULL LIMIT 1`,
    [documentId],
  );
  if ((pending.rowCount ?? 0) > 0) {
    throw new HttpError(
      409,
      'Section content changed; retry after invalidation is processed',
      'ContentInvalidationPending',
    );
  }
}

/** Drains one tree's pending content evidence under its row lock. */
export async function drainContentInvalidationsForTree(
  documentId: string,
  deps?: ReviewCommitDeps,
): Promise<void> {
  const pending = await pool.query<{pinned: boolean}>(
    `SELECT t.template_id IS NOT NULL AS pinned
       FROM tree_content_invalidations i
       JOIN document_trees t ON t.document_id = i.tree_document_id
      WHERE i.tree_document_id = $1 AND i.processed_at IS NULL
      LIMIT 1`,
    [documentId],
  );
  const row = pending.rows[0];
  if (row === undefined) return;
  if (!row.pinned) {
    // A tree that became unpinned after the row was written has no review
    // state to guard. Consume the evidence without loading a template.
    await pool.query(
      `UPDATE tree_content_invalidations
          SET processed_at = now(), attempts = attempts + 1, last_error = NULL
        WHERE tree_document_id = $1 AND processed_at IS NULL`,
      [documentId],
    );
    return;
  }
  await withTreeLock(documentId, async (client, tree, afterCommit) => {
    await drainPendingContentInvalidations(client, tree, afterCommit, deps);
  });
}

/** Immediate post-commit drain for one changed section content document. */
export async function drainContentInvalidationsForContentDocument(
  contentDocumentId: string,
  deps?: ReviewCommitDeps,
): Promise<void> {
  const pending = await pool.query<{tree_document_id: string}>(
    `SELECT DISTINCT tree_document_id
       FROM tree_content_invalidations
      WHERE content_document_id = $1 AND processed_at IS NULL`,
    [contentDocumentId],
  );
  for (const row of pending.rows) {
    await drainContentInvalidationsForTree(row.tree_document_id, deps);
  }
}

/**
 * Retry/monitoring sweep for rows whose immediate drain failed. The durable
 * content commit is never rolled back; the worker closes the evidence gap.
 */
export async function sweepContentInvalidations(
  deps?: ReviewCommitDeps,
): Promise<void> {
  const pending = await pool.query<{tree_document_id: string}>(
    `SELECT DISTINCT tree_document_id
       FROM tree_content_invalidations
      WHERE processed_at IS NULL
      ORDER BY tree_document_id
      LIMIT 100`,
  );
  for (const row of pending.rows) {
    try {
      await drainContentInvalidationsForTree(row.tree_document_id, deps);
    } catch {
      operationalError('TreePublishFailed', '/api/documents/:id/tree');
    }
  }
}
