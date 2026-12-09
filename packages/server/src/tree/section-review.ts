import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {HttpError} from '../types.js';
import {
  loadReviewTree,
  loadSectionRequirement,
  resolveNodeCapabilities,
  sectionAuthorWith,
  withTreeLock,
  type ReviewTree,
  type SectionAccess,
} from './review-db.js';
import type {
  TreeReviewEvent,
  TreeSectionRequirement,
} from './review-types.js';
import type {TreeClaims} from './claims.js';

export {
  deriveSectionState,
  loadSectionAuthor,
} from './review-db.js';

type ReviewNode = {
  sectionTypeKey: string;
  review: 'required' | 'optional' | 'none';
  workflow: {id: string; version: number};
};

function reviewNode(tree: ReviewTree, nodeId: string): ReviewNode {
  const node = tree.rows.find((row) => row.id === nodeId);
  if (node === undefined) {
    throw new HttpError(404, `Section not found: ${nodeId}`, 'TreeSectionNotFound');
  }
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
  const workflow = tree.manifest.workflow;
  if (workflow === undefined || sectionType.review === 'none') {
    throw new HttpError(
      409,
      'This section does not participate in review',
      'ReviewNotRequired',
    );
  }
  return {
    sectionTypeKey: node.sectionTypeKey,
    review: sectionType.review,
    workflow,
  };
}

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

function reviewDenied(): HttpError {
  return new HttpError(
    403,
    'You cannot review this section.',
    'ReviewDenied',
  );
}

function selfApproval(): HttpError {
  return new HttpError(
    403,
    'A section cannot be accepted by its submitter or last editor.',
    'SelfApproval',
  );
}

function stateConflict(expected: string, actual: string): HttpError {
  return new HttpError(
    409,
    `The section is ${actual}, not ${expected}`,
    'SectionStateConflict',
    {state: actual},
  );
}

function digestMismatch(): HttpError {
  return new HttpError(
    409,
    'The section content changed since it was loaded',
    'SectionChanged',
  );
}

function requireReviewCapability(
  tree: ReviewTree,
  nodeId: string,
  claims: TreeClaims,
): void {
  if (!resolveNodeCapabilities(tree, nodeId, claims).has('review')) {
    throw reviewDenied();
  }
}

async function reloadRequirement(
  client: PoolClient,
  documentId: string,
  nodeId: string,
  access: SectionAccess,
): Promise<TreeSectionRequirement> {
  const fresh = await loadReviewTree(client, documentId);
  return loadSectionRequirement(fresh, nodeId, access);
}

async function insertReviewEvent(
  client: PoolClient,
  input: {
    documentId: string;
    nodeIds: string[];
    transition: TreeReviewEvent['transition'];
    fromState: string | null;
    toState: string | null;
    guardResults: Record<string, boolean>;
    decisionContext: Record<string, unknown> | null;
    actor: Actor;
    reason: string | null;
  },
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

async function insertSignoff(
  client: PoolClient,
  input: {
    documentId: string;
    nodeId: string;
    decision: 'accept' | 'return' | 'reopen';
    digest: string;
    workflowId: string;
    workflowVersion: number;
    actor: Actor;
    reason: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO tree_section_signoffs
       (tree_document_id, node_id, decision, digest, workflow_id,
        workflow_version, actor_id, actor_name, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.documentId,
      input.nodeId,
      input.decision,
      input.digest,
      input.workflowId,
      input.workflowVersion,
      input.actor.id,
      input.actor.name,
      input.reason,
    ],
  );
}

function decisionContext(
  tree: ReviewTree,
  digest: string,
  workflow: {id: string; version: number},
): Record<string, unknown> {
  return {
    templateId: tree.pin.id,
    templateVersion: tree.pin.version,
    templateManifestHash: tree.pin.manifestHash,
    workflowId: workflow.id,
    workflowVersion: workflow.version,
    digest,
  };
}

export async function submitSection(input: {
  documentId: string;
  nodeId: string;
  expectedDigest: string;
  actor: Actor;
  claims: TreeClaims;
}): Promise<TreeSectionRequirement> {
  return withTreeLock(input.documentId, async (client, tree) => {
    const node = reviewNode(tree, input.nodeId);
    const access: SectionAccess = {claims: input.claims, actor: input.actor};
    const requirement = await loadSectionRequirement(
      tree,
      input.nodeId,
      access,
    );
    if (requirement.digest !== input.expectedDigest) {
      throw digestMismatch();
    }
    if (!requirement.requiredMet || !requirement.blockingChecksPass) {
      throw new HttpError(
        409,
        'Submission requirements are not met',
        'RequirementsNotMet',
        {
          requiredMet: requirement.requiredMet,
          blockingChecksPass: requirement.blockingChecksPass,
          checks: requirement.checks.filter(
            (check) => check.severity === 'blocking' && check.status !== 'pass',
          ),
        },
      );
    }
    await insertReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: [input.nodeId],
      transition: 'submit',
      fromState: requirement.state,
      toState: 'submitted',
      guardResults: {
        digestMatches: true,
        requiredMet: true,
        blockingChecksPass: true,
      },
      decisionContext: decisionContext(tree, requirement.digest, node.workflow),
      actor: input.actor,
      reason: null,
    });
    return reloadRequirement(client, input.documentId, input.nodeId, access);
  });
}

export async function acceptSection(input: {
  documentId: string;
  nodeId: string;
  expectedDigest: string;
  actor: Actor;
  claims: TreeClaims;
  reason?: string;
}): Promise<TreeSectionRequirement> {
  return withTreeLock(input.documentId, async (client, tree) => {
    const node = reviewNode(tree, input.nodeId);
    const access: SectionAccess = {claims: input.claims, actor: input.actor};
    const requirement = await loadSectionRequirement(
      tree,
      input.nodeId,
      access,
    );
    if (requirement.state !== 'submitted') {
      throw stateConflict('submitted', requirement.state);
    }
    if (requirement.digest !== input.expectedDigest) {
      throw digestMismatch();
    }
    requireReviewCapability(tree, input.nodeId, input.claims);

    const submitter = tree.sectionEvents
      .filter(
        (event) =>
          event.transition === 'submit' &&
          event.nodeIds.includes(input.nodeId),
      )
      .at(-1);
    const author = await sectionAuthorWith(
      client,
      input.documentId,
      input.nodeId,
    );
    if (
      (submitter !== undefined && submitter.actorId === input.actor.id) ||
      (author !== null && author === input.actor.id)
    ) {
      throw selfApproval();
    }

    await insertSignoff(client, {
      documentId: input.documentId,
      nodeId: input.nodeId,
      decision: 'accept',
      digest: requirement.digest,
      workflowId: node.workflow.id,
      workflowVersion: node.workflow.version,
      actor: input.actor,
      reason: normalizedReason(input.reason),
    });
    await insertReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: [input.nodeId],
      transition: 'accept',
      fromState: requirement.state,
      toState: 'accepted',
      guardResults: {
        digestMatches: true,
        reviewAllowed: true,
        notSubmitterOrAuthor: true,
      },
      decisionContext: decisionContext(tree, requirement.digest, node.workflow),
      actor: input.actor,
      reason: normalizedReason(input.reason),
    });
    return reloadRequirement(client, input.documentId, input.nodeId, access);
  });
}

export async function returnSection(input: {
  documentId: string;
  nodeId: string;
  expectedDigest: string;
  actor: Actor;
  claims: TreeClaims;
  reason: string;
}): Promise<TreeSectionRequirement> {
  const reason = requireReason(input.reason);
  return withTreeLock(input.documentId, async (client, tree) => {
    const node = reviewNode(tree, input.nodeId);
    const access: SectionAccess = {claims: input.claims, actor: input.actor};
    const requirement = await loadSectionRequirement(
      tree,
      input.nodeId,
      access,
    );
    if (requirement.state !== 'submitted') {
      throw stateConflict('submitted', requirement.state);
    }
    if (requirement.digest !== input.expectedDigest) {
      throw digestMismatch();
    }
    requireReviewCapability(tree, input.nodeId, input.claims);

    await insertSignoff(client, {
      documentId: input.documentId,
      nodeId: input.nodeId,
      decision: 'return',
      digest: requirement.digest,
      workflowId: node.workflow.id,
      workflowVersion: node.workflow.version,
      actor: input.actor,
      reason,
    });
    await insertReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: [input.nodeId],
      transition: 'return',
      fromState: requirement.state,
      toState: 'returned',
      guardResults: {digestMatches: true, reviewAllowed: true},
      decisionContext: decisionContext(tree, requirement.digest, node.workflow),
      actor: input.actor,
      reason,
    });
    return reloadRequirement(client, input.documentId, input.nodeId, access);
  });
}

export async function reopenSection(input: {
  documentId: string;
  nodeId: string;
  actor: Actor;
  claims: TreeClaims;
  reason: string;
}): Promise<TreeSectionRequirement> {
  const reason = requireReason(input.reason);
  return withTreeLock(input.documentId, async (client, tree) => {
    const node = reviewNode(tree, input.nodeId);
    const access: SectionAccess = {claims: input.claims, actor: input.actor};
    const requirement = await loadSectionRequirement(
      tree,
      input.nodeId,
      access,
    );
    if (requirement.state !== 'accepted') {
      throw stateConflict('accepted', requirement.state);
    }
    requireReviewCapability(tree, input.nodeId, input.claims);

    await insertSignoff(client, {
      documentId: input.documentId,
      nodeId: input.nodeId,
      decision: 'reopen',
      digest: requirement.digest,
      workflowId: node.workflow.id,
      workflowVersion: node.workflow.version,
      actor: input.actor,
      reason,
    });
    await insertReviewEvent(client, {
      documentId: input.documentId,
      nodeIds: [input.nodeId],
      transition: 'reopen',
      fromState: requirement.state,
      toState: 'changed',
      guardResults: {reviewAllowed: true},
      decisionContext: decisionContext(tree, requirement.digest, node.workflow),
      actor: input.actor,
      reason,
    });
    return reloadRequirement(client, input.documentId, input.nodeId, access);
  });
}
