import type {PoolClient} from 'pg';

import type {Actor} from '../auth-types.js';
import {pool} from '../db-pool.js';

const SECTION_TRANSITIONS =
  "('submit', 'accept', 'return', 'reopen', 'changed')";

/**
 * Appends the durable `changed` evidence for an accepted section. It is a
 * no-op unless the newest section event is `accept`: a repeated edit must not
 * append more evidence, and a section that was never accepted has nothing to
 * invalidate.
 */
export async function invalidateSectionAcceptance(
  client: PoolClient,
  input: {
    documentId: string;
    nodeId: string;
    actor: Actor;
    reason: string;
  },
): Promise<boolean> {
  const latest = await client.query<{transition: string}>(
    `SELECT transition
       FROM tree_review_events
      WHERE tree_document_id = $1
        AND node_ids @> ARRAY[$2]::text[]
        AND transition IN ${SECTION_TRANSITIONS}
      ORDER BY seq DESC
      LIMIT 1`,
    [input.documentId, input.nodeId],
  );
  if (latest.rows[0]?.transition !== 'accept') return false;

  const {appendReviewEvent} = await import('./review-db.js');
  await appendReviewEvent(client, {
    documentId: input.documentId,
    nodeIds: [input.nodeId],
    transition: 'changed',
    fromState: 'accepted',
    toState: 'changed',
    guardResults: {acceptanceInvalidated: true},
    decisionContext: {reason: input.reason},
    actor: input.actor,
    reason: input.reason,
  });
  return true;
}

/**
 * Marks the tree's acceptance as invalid. `accepted_at` stays as evidence;
 * only a new tree accept clears `acceptance_invalidated_at`. An ordinary
 * content change only invalidates a tree that was actually accepted; a
 * structural change passed with `force` also stamps a never-accepted tree so a
 * later derivation cannot drift back to `accepted` after sections were
 * re-seeded.
 */
export async function invalidateTreeAcceptance(
  client: PoolClient,
  input: {
    documentId: string;
    actor: Actor;
    reason: string;
    nodeIds?: string[];
    force?: boolean;
  },
): Promise<void> {
  await client.query(
    `UPDATE document_trees
        SET acceptance_invalidated_at = now(), updated_at = now()
      WHERE document_id = $1
        AND acceptance_invalidated_at IS NULL
        ${input.force === true ? '' : 'AND accepted_at IS NOT NULL'}`,
    [input.documentId],
  );
}

/**
 * The persistence hook: a committed content edit resolves the owning tree and
 * section, computes the current digest, and compares it to the latest accept.
 * A mismatch appends `changed` and invalidates tree acceptance. Reverting to
 * the accepted bytes later does not clear the sticky invalidation.
 */
export async function recordContentInvalidation(input: {
  contentDocumentId: string;
  actor: Actor;
}): Promise<void> {
  const resolved = await pool.query<{
    tree_document_id: string;
    node_id: string;
  }>(
    `SELECT c.tree_document_id, n.id AS node_id
       FROM document_tree_content c
       JOIN document_nodes n
         ON n.content_document_id = c.content_document_id
        AND n.document_id = c.tree_document_id
      WHERE c.content_document_id = $1
      LIMIT 1`,
    [input.contentDocumentId],
  );
  const target = resolved.rows[0];
  if (target === undefined) return;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT 1 FROM document_trees WHERE document_id = $1 FOR UPDATE`,
      [target.tree_document_id],
    );
    const {loadReviewTree, loadSectionRequirement} = await import(
      './review-db.js'
    );
    const tree = await loadReviewTree(client, target.tree_document_id);
    const requirement = await loadSectionRequirement(tree, target.node_id);
    const latestAccept = tree.signoffs
      .filter(
        (signoff) =>
          signoff.nodeId === target.node_id && signoff.decision === 'accept',
      )
      .at(-1);
    if (
      latestAccept !== undefined &&
      latestAccept.digest !== requirement.digest
    ) {
      const reason = 'Section content changed';
      await invalidateSectionAcceptance(client, {
        documentId: target.tree_document_id,
        nodeId: target.node_id,
        actor: input.actor,
        reason,
      });
      await invalidateTreeAcceptance(client, {
        documentId: target.tree_document_id,
        actor: input.actor,
        reason,
        nodeIds: [target.node_id],
      });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
