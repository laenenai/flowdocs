import type {AccessClaims, Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {toTreeClaims, type TreeClaims} from './claims.js';
import {
  loadReviewTree,
  loadSectionAuthor,
  loadSectionRequirement,
  resolveNodeCapabilities,
  resolveTreeCapabilities,
  type ReviewTree,
} from './review-db.js';
import {deriveTreeReviewState} from './tree-review.js';
import type {
  TreeRequirements,
  TreeReviewAction,
  TreeSectionRequirement,
} from './review-types.js';

function treeWideClaims(
  access: AccessClaims,
  tree: ReviewTree,
  resource: {bucket: string; key: string},
): TreeClaims | null {
  return toTreeClaims(access, {
    treeId: tree.documentId,
    bucket: resource.bucket,
    key: resource.key,
    documentId: tree.documentId,
  });
}

function sectionClaims(
  access: AccessClaims,
  tree: ReviewTree,
  resource: {bucket: string; key: string},
  nodeId: string,
  contentDocumentId: string,
): TreeClaims | null {
  return toTreeClaims(access, {
    treeId: tree.documentId,
    bucket: resource.bucket,
    key: resource.key,
    nodeId,
    documentId: contentDocumentId,
  });
}

function treeState(
  tree: ReviewTree,
  sections: readonly TreeSectionRequirement[],
  events: ReviewTree['treeEvents'],
): TreeRequirements['state'] {
  if (tree.manifest.workflow === undefined) return 'draft';
  return deriveTreeReviewState({
    sections,
    events,
    acceptanceInvalidated: tree.acceptanceInvalidatedAt !== null,
  });
}

function treeActions(input: {
  tree: ReviewTree;
  sections: readonly TreeSectionRequirement[];
  state: TreeRequirements['state'];
  claims: TreeClaims;
}): TreeReviewAction[] {
  const required = input.sections.filter(
    (section) => section.review === 'required',
  );
  if (
    input.tree.manifest.workflow === undefined ||
    required.length === 0 ||
    !resolveTreeCapabilities(input.tree, input.claims).has('manage_tree')
  ) {
    return [];
  }
  const actions: TreeReviewAction[] = [];
  const acceptanceMet = required.every(
    (section) => section.state === 'accepted' && section.blockingChecksPass,
  );
  if (acceptanceMet && input.state !== 'accepted') actions.push('accept');
  if (input.state === 'in_review' || input.state === 'accepted') {
    actions.push('return');
  }
  if (input.state === 'accepted') actions.push('reopen');
  return actions;
}

function sectionClaimMatchesRow(
  claims: TreeClaims,
  row: ReviewTree['rows'][number],
): boolean {
  if (claims.scope !== 'section') return false;
  if (claims.binding.nodeId === undefined) return false;
  if (claims.binding.nodeId !== row.id) return false;
  return (
    claims.binding.documentId === undefined ||
    claims.binding.documentId === row.contentDocumentId
  );
}

/**
 * Projects the tree's review requirements for the caller: visible sections'
 * blocks, checks, derived state, digest, and allowed actions, plus the tree
 * aggregate over visible required sections. A section-bound token sees only
 * the sections its grants resolve and that grant effective `read`; aggregates
 * and `latestEvent` are scoped to the same set. An authorized caller on a
 * blank or no-review tree gets an empty `draft` projection, not a denial.
 */
export async function getTreeRequirements(input: {
  documentId: string;
  actor: Actor;
  claims?: TreeClaims;
  access?: AccessClaims;
  resource?: {bucket: string; key: string};
}): Promise<TreeRequirements> {
  if (input.access === undefined && input.claims === undefined) {
    throw new HttpError(403, 'Tree access denied', 'TreeForbidden');
  }
  if (input.access !== undefined && input.resource === undefined) {
    throw new HttpError(403, 'Tree access denied', 'TreeForbidden');
  }
  const tree = await loadReviewTree(pool, input.documentId);
  const treeWide =
    input.access === undefined
      ? input.claims!.scope === 'tree-wide'
        ? input.claims!
        : null
      : treeWideClaims(input.access, tree, input.resource!);
  const sections: TreeSectionRequirement[] = [];
  let readable = false;
  for (const row of tree.rows) {
    let claims: TreeClaims | null;
    if (input.access === undefined) {
      claims =
        treeWide ?? (sectionClaimMatchesRow(input.claims!, row)
          ? input.claims!
          : null);
    } else if (treeWide !== null) {
      claims = treeWide;
    } else if (row.contentDocumentId === null) {
      claims = null;
    } else {
      claims = sectionClaims(
        input.access,
        tree,
        input.resource!,
        row.id,
        row.contentDocumentId,
      );
    }
    if (claims === null) continue;
    if (!resolveNodeCapabilities(tree, row.id, claims).has('read')) continue;
    readable = true;
    const requirement = await loadSectionRequirement(
      tree,
      row.id,
      {claims, actor: input.actor},
      {sectionAuthor: await loadSectionAuthor(tree.documentId, row.id)},
    );
    if (requirement.review !== 'none') sections.push(requirement);
  }
  if (!readable) {
    throw new HttpError(403, 'Tree access denied', 'TreeForbidden');
  }

  const required = sections.filter((section) => section.review === 'required');
  const state = treeState(
    tree,
    sections,
    treeWide !== null ? tree.treeEvents : [],
  );
  const actions = new Set<TreeReviewAction>(
    sections.flatMap((section) => section.allowedActions),
  );
  if (treeWide !== null) {
    for (const action of treeActions({
      tree,
      sections,
      state,
      claims: treeWide,
    })) {
      actions.add(action);
    }
  }

  const visibleNodeIds = new Set(sections.map((section) => section.nodeId));
  const events = tree.sectionEvents.filter(
    (event) =>
      event.nodeIds.length > 0 &&
      event.nodeIds.every((nodeId) => visibleNodeIds.has(nodeId)),
  );
  if (treeWide !== null) {
    events.push(...tree.treeEvents);
  }
  const latestEvent =
    events.sort((left, right) => left.seq - right.seq).at(-1) ?? null;

  return {
    documentId: input.documentId,
    treeVersion: tree.treeVersion,
    state,
    template: {
      id: tree.pin.id,
      version: tree.pin.version,
      label: tree.manifest.label,
    },
    sections,
    summary: {
      requiredTotal: required.length,
      requiredAccepted: required.filter(
        (section) => section.state === 'accepted',
      ).length,
      blockingFailures: required.filter(
        (section) => !section.blockingChecksPass,
      ).length,
      submissionMet:
        required.length > 0 &&
        required.every(
          (section) => section.requiredMet && section.blockingChecksPass,
        ),
      acceptanceMet:
        required.length > 0 &&
        required.every(
          (section) => section.state === 'accepted' && section.blockingChecksPass,
        ),
    },
    allowedActions: [...actions],
    latestEvent,
  };
}
