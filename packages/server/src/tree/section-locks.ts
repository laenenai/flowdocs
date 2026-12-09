import type {Actor} from '../auth-types.js';
import {HttpError} from '../types.js';
import type {TreeClaims} from './claims.js';
import {
  assertNoPendingContentInvalidations,
  drainContentInvalidationsForTree,
  hasLockOverrideRole,
  loadReviewTree,
  loadSectionRequirement,
  recordReviewStreamEvent,
  resolveNodeCapabilities,
  withTreeLock,
  type ReviewCommitDeps,
  type SectionAccess,
} from './review-db.js';
import {
  invalidateSectionAcceptance,
  invalidateTreeAcceptance,
} from './review-invalidation.js';
import type {TreeSectionRequirement} from './review-types.js';

function normalizedReason(reason: string | undefined): string | null {
  if (reason === undefined) return null;
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed;
}

function sectionNotFound(nodeId: string): HttpError {
  return new HttpError(
    404,
    `Section not found: ${nodeId}`,
    'TreeSectionNotFound',
  );
}

function blockNotFound(blockId: string): HttpError {
  return new HttpError(404, `Block not found: ${blockId}`, 'TreeBlockNotFound');
}

function templateUnavailable(sectionTypeKey: string): HttpError {
  return new HttpError(
    409,
    `Section type ${sectionTypeKey} is not declared by the pinned template`,
    'TreeTemplateUnavailable',
  );
}

function blockNotLockable(): HttpError {
  return new HttpError(
    409,
    'Only a readonly section block can be locked or unlocked',
    'BlockNotLockable',
  );
}

function lockDenied(): HttpError {
  return new HttpError(
    403,
    'You cannot change this block lock.',
    'LockDenied',
  );
}

/**
 * Locks or unlocks one protected (readonly) section block. The lock state is
 * part of the section digest, so an accepted section gets durable `changed`
 * evidence and the tree acceptance is invalidated. The caller's transaction is
 * serialized by the tree row lock.
 */
export async function setSectionBlockLock(input: {
  documentId: string;
  nodeId: string;
  blockId: string;
  locked: boolean;
  actor: Actor;
  claims: TreeClaims;
  reason?: string;
  deps?: ReviewCommitDeps;
}): Promise<TreeSectionRequirement> {
  await drainContentInvalidationsForTree(input.documentId, input.deps);
  return withTreeLock(input.documentId, async (client, tree, afterCommit) => {
    await assertNoPendingContentInvalidations(client, input.documentId);
    const node = tree.rows.find((row) => row.id === input.nodeId);
    if (node === undefined) throw sectionNotFound(input.nodeId);
    if (node.sectionTypeKey === null || node.sectionTypeKey === undefined) {
      throw templateUnavailable('');
    }
    const sectionType = tree.manifest.sectionTypes[node.sectionTypeKey];
    if (sectionType === undefined) {
      throw templateUnavailable(node.sectionTypeKey);
    }
    const block = node.blocks.find(
      (candidate) => candidate.blockId === input.blockId,
    );
    if (block === undefined) throw blockNotFound(input.blockId);
    if (!block.readonly) throw blockNotLockable();

    const capabilities = resolveNodeCapabilities(
      tree,
      input.nodeId,
      input.claims,
    );
    if (input.locked) {
      if (!capabilities.has('edit') && !capabilities.has('manage_tree')) {
        throw lockDenied();
      }
    } else {
      const overrideRole = hasLockOverrideRole(
        input.claims,
        input.nodeId,
        sectionType,
      );
      if (!capabilities.has('manage_tree') && !overrideRole) {
        throw lockDenied();
      }
    }

    const access: SectionAccess = {claims: input.claims, actor: input.actor};
    const before = await loadSectionRequirement(tree, input.nodeId, access);

    const action = input.locked ? 'lock' : 'unlock';
    const reason = normalizedReason(input.reason);
    await client.query(
      `UPDATE tree_section_blocks
          SET locked = $1
        WHERE tree_document_id = $2 AND node_id = $3 AND block_id = $4`,
      [input.locked, input.documentId, input.nodeId, input.blockId],
    );
    await client.query(
      `INSERT INTO tree_section_block_lock_events
         (tree_document_id, node_id, block_id, action, actor_id, actor_name,
          reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.documentId,
        input.nodeId,
        input.blockId,
        action,
        input.actor.id,
        input.actor.name,
        reason,
      ],
    );

    if (before.state === 'accepted') {
      const invalidationReason = input.locked
        ? 'Section block locked'
        : 'Section block unlocked';
      await invalidateSectionAcceptance(client, {
        documentId: input.documentId,
        nodeId: input.nodeId,
        actor: input.actor,
        reason: invalidationReason,
      });
      await invalidateTreeAcceptance(client, {
        documentId: input.documentId,
        actor: input.actor,
        reason: invalidationReason,
        nodeIds: [input.nodeId],
      });
    }

    await recordReviewStreamEvent(
      client,
      tree,
      input.actor,
      afterCommit,
      input.deps,
    );
    const fresh = await loadReviewTree(client, input.documentId);
    return loadSectionRequirement(fresh, input.nodeId, access);
  });
}
