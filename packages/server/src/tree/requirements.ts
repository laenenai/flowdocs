import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';
import type {TreeClaims} from './claims.js';
import {
  loadReviewTree,
  loadSectionRequirement,
  resolveTreeCapabilities,
  type ReviewTree,
} from './review-db.js';
import {deriveTreeReviewState} from './tree-review.js';
import type {
  TreeRequirements,
  TreeReviewAction,
  TreeSectionRequirement,
} from './review-types.js';

async function allSections(
  tree: ReviewTree,
  claims: TreeClaims,
  actor: Actor,
): Promise<TreeSectionRequirement[]> {
  const sections: TreeSectionRequirement[] = [];
  for (const row of tree.rows) {
    const requirement = await loadSectionRequirement(tree, row.id, {
      claims,
      actor,
    });
    if (requirement.review !== 'none') sections.push(requirement);
  }
  return sections;
}

function treeState(
  tree: ReviewTree,
  sections: readonly TreeSectionRequirement[],
): TreeRequirements['state'] {
  if (tree.manifest.workflow === undefined) return 'draft';
  return deriveTreeReviewState({
    sections,
    events: tree.treeEvents,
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

/**
 * Projects the tree's review requirements for the caller: every section's
 * blocks, checks, derived state, digest, and allowed actions, plus the tree
 * aggregate over required sections. A tree with no workflow or no required
 * section stays `draft` and exposes no tree-level actions.
 */
export async function getTreeRequirements(input: {
  documentId: string;
  actor: Actor;
  claims: TreeClaims;
}): Promise<TreeRequirements> {
  const tree = await loadReviewTree(pool, input.documentId);
  const sections = await allSections(tree, input.claims, input.actor);
  const required = sections.filter((section) => section.review === 'required');
  const state = treeState(tree, sections);
  const actions = new Set<TreeReviewAction>(
    sections.flatMap((section) => section.allowedActions),
  );
  for (const action of treeActions({
    tree,
    sections,
    state,
    claims: input.claims,
  })) {
    actions.add(action);
  }

  const latestEvent = [...tree.sectionEvents, ...tree.treeEvents]
    .sort((left, right) => left.seq - right.seq)
    .at(-1) ?? null;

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
