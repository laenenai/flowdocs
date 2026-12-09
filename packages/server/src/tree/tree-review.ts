import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {HttpError} from '../types.js';
import type {TreeClaims} from './claims.js';
import {
  appendReviewEvent,
  assertNoPendingContentInvalidations,
  drainContentInvalidationsForTree,
  loadSectionRequirement,
  recordReviewStreamEvent,
  resolveTreeCapabilities,
  withTreeLock,
  type ReviewCommitDeps,
  type ReviewTree,
} from './review-db.js';
import type {
  TreeReviewEvent,
  TreeReviewState,
  TreeSectionRequirement,
} from './review-types.js';

function normalizedReason(reason: string | undefined): string | null {
  if (reason === undefined) return null;
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed;
}

function requireReason(reason: string | undefined): string {
  const normalized = normalizedReason(reason);
  if (normalized === null) {
    throw new HttpError(422, 'A reason is required', 'ReasonRequired');
  }
  return normalized;
}

function reviewNotRequired(): HttpError {
  return new HttpError(
    409,
    'This tree does not participate in review',
    'ReviewNotRequired',
  );
}

function manageTreeRequired(): HttpError {
  return new HttpError(
    403,
    'Accepting or returning a tree requires manage_tree.',
    'ManageTreeRequired',
  );
}

function requireReviewWorkflow(tree: ReviewTree): {
  id: string;
  version: number;
} {
  const workflow = tree.manifest.workflow;
  if (workflow === undefined) throw reviewNotRequired();
  return workflow;
}

function requireManageTree(tree: ReviewTree, claims: TreeClaims): void {
  if (!resolveTreeCapabilities(tree, claims).has('manage_tree')) {
    throw manageTreeRequired();
  }
}

async function allSections(
  tree: ReviewTree,
  claims: TreeClaims,
  actor: Actor,
): Promise<TreeSectionRequirement[]> {
  const sections: TreeSectionRequirement[] = [];
  for (const row of tree.rows) {
    sections.push(
      await loadSectionRequirement(tree, row.id, {claims, actor}),
    );
  }
  return sections;
}

function decisionContext(
  tree: ReviewTree,
  workflow: {id: string; version: number},
): Record<string, unknown> {
  return {
    templateId: tree.pin.id,
    templateVersion: tree.pin.version,
    templateManifestHash: tree.pin.manifestHash,
    workflowId: workflow.id,
    workflowVersion: workflow.version,
  };
}

/**
 * The tree aggregate over required sections only:
 * - `returned` when any required section is returned and no accept has since
 *   happened, or the latest tree transition is a return;
 * - `accepted` when every required section is accepted and passes every
 *   blocking check;
 * - `in_review` when at least one required section is submitted;
 * - otherwise `draft`.
 * A tree with no required section never derives beyond draft.
 */
export function deriveTreeReviewState(input: {
  sections: readonly Pick<
    TreeSectionRequirement,
    'review' | 'state' | 'blockingChecksPass'
  >[];
  events: readonly TreeReviewEvent[];
  /** Durable structural invalidation must never derive back to accepted. */
  acceptanceInvalidated?: boolean;
}): TreeReviewState {
  const required = input.sections.filter(
    (section) => section.review === 'required',
  );
  if (required.length === 0) return 'draft';

  const latestTreeEvent = [...input.events]
    .reverse()
    .find((event) => event.transition.startsWith('tree_'));
  if (latestTreeEvent?.transition === 'tree_return') return 'returned';
  if (latestTreeEvent?.transition === 'tree_reopen') return 'draft';
  if (required.some((section) => section.state === 'returned')) {
    return 'returned';
  }
  if (
    input.acceptanceInvalidated !== true &&
    required.every(
      (section) =>
        section.state === 'accepted' && section.blockingChecksPass,
    )
  ) {
    return 'accepted';
  }
  if (required.some((section) => section.state === 'submitted')) {
    return 'in_review';
  }
  return 'draft';
}

export async function acceptTree(input: {
  documentId: string;
  actor: Actor;
  claims: TreeClaims;
  reason?: string;
  deps?: ReviewCommitDeps;
}): Promise<{state: 'accepted'}> {
  await drainContentInvalidationsForTree(input.documentId, input.deps);
  return withTreeLock(input.documentId, async (client, tree, afterCommit) => {
    await assertNoPendingContentInvalidations(client, input.documentId);
    const workflow = requireReviewWorkflow(tree);
    requireManageTree(tree, input.claims);
    const sections = await allSections(tree, input.claims, input.actor);
    const required = sections.filter(
      (section) => section.review === 'required',
    );
    if (required.length === 0) {
      throw new HttpError(
        409,
        'A tree without required sections cannot be accepted',
        'RequirementsNotMet',
        {requiredTotal: 0},
      );
    }
    const blockingFailures = required.filter(
      (section) => !section.blockingChecksPass,
    );
    const unaccepted = required.filter(
      (section) => section.state !== 'accepted',
    );
    if (unaccepted.length > 0 || blockingFailures.length > 0) {
      throw new HttpError(
        409,
        'Tree acceptance requirements are not met',
        'RequirementsNotMet',
        {
          unaccepted: unaccepted.map((section) => ({
            nodeId: section.nodeId,
            state: section.state,
          })),
          blockingFailures: blockingFailures.map((section) => ({
            nodeId: section.nodeId,
            checks: section.checks.filter(
              (check) =>
                check.severity === 'blocking' && check.status !== 'pass',
            ),
          })),
        },
      );
    }

    await appendReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: required.map((section) => section.nodeId),
      transition: 'tree_accept',
      fromState: deriveTreeReviewState({
        sections,
        events: tree.treeEvents,
        acceptanceInvalidated: tree.acceptanceInvalidatedAt !== null,
      }),
      toState: 'accepted',
      guardResults: {
        requiredAccepted: true,
        blockingChecksPass: true,
        manageTree: true,
      },
      decisionContext: decisionContext(tree, workflow),
      actor: input.actor,
      reason: normalizedReason(input.reason),
    });
    await client.query(
      `UPDATE document_trees
          SET accepted_at = now(), acceptance_invalidated_at = NULL,
              updated_at = now()
        WHERE document_id = $1`,
      [input.documentId],
    );
    await recordReviewStreamEvent(
      client,
      tree,
      input.actor,
      afterCommit,
      input.deps,
    );
    return {state: 'accepted'};
  });
}

export async function returnTree(input: {
  documentId: string;
  nodeIds: string[];
  actor: Actor;
  claims: TreeClaims;
  reason: string;
  deps?: ReviewCommitDeps;
}): Promise<{state: 'returned'}> {
  const reason = requireReason(input.reason);
  await drainContentInvalidationsForTree(input.documentId, input.deps);
  return withTreeLock(input.documentId, async (client, tree, afterCommit) => {
    await assertNoPendingContentInvalidations(client, input.documentId);
    const workflow = requireReviewWorkflow(tree);
    requireManageTree(tree, input.claims);
    const sections = await allSections(tree, input.claims, input.actor);
    const required = sections.filter(
      (section) => section.review === 'required',
    );
    const requiredIds = new Set(required.map((section) => section.nodeId));
    if (
      input.nodeIds.length === 0 ||
      input.nodeIds.some((nodeId) => !requiredIds.has(nodeId))
    ) {
      throw new HttpError(
        422,
        'A tree return must name required sections',
        'TreeReviewSectionInvalid',
      );
    }

    await appendReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: [...input.nodeIds],
      transition: 'tree_return',
      fromState: deriveTreeReviewState({
        sections,
        events: tree.treeEvents,
        acceptanceInvalidated: tree.acceptanceInvalidatedAt !== null,
      }),
      toState: 'returned',
      guardResults: {requiredSections: true, manageTree: true},
      decisionContext: decisionContext(tree, workflow),
      actor: input.actor,
      reason,
    });
    await client.query(
      `UPDATE document_trees
          SET acceptance_invalidated_at = now(), updated_at = now()
        WHERE document_id = $1`,
      [input.documentId],
    );
    await recordReviewStreamEvent(
      client,
      tree,
      input.actor,
      afterCommit,
      input.deps,
    );
    return {state: 'returned'};
  });
}

export async function reopenTree(input: {
  documentId: string;
  actor: Actor;
  claims: TreeClaims;
  reason: string;
  deps?: ReviewCommitDeps;
}): Promise<{state: 'changed'}> {
  const reason = requireReason(input.reason);
  await drainContentInvalidationsForTree(input.documentId, input.deps);
  return withTreeLock(input.documentId, async (client, tree, afterCommit) => {
    await assertNoPendingContentInvalidations(client, input.documentId);
    const workflow = requireReviewWorkflow(tree);
    requireManageTree(tree, input.claims);
    if (
      tree.acceptedAt === null ||
      tree.acceptanceInvalidatedAt !== null
    ) {
      throw new HttpError(
        409,
        'Only an accepted tree can be reopened',
        'TreeNotAccepted',
      );
    }
    const sections = await allSections(tree, input.claims, input.actor);
    await appendReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: sections
        .filter((section) => section.review === 'required')
        .map((section) => section.nodeId),
      transition: 'tree_reopen',
      fromState: 'accepted',
      toState: 'changed',
      guardResults: {manageTree: true},
      decisionContext: decisionContext(tree, workflow),
      actor: input.actor,
      reason,
    });
    await client.query(
      `UPDATE document_trees
          SET acceptance_invalidated_at = now(), updated_at = now()
        WHERE document_id = $1`,
      [input.documentId],
    );
    await recordReviewStreamEvent(
      client,
      tree,
      input.actor,
      afterCommit,
      input.deps,
    );
    return {state: 'changed'};
  });
}
