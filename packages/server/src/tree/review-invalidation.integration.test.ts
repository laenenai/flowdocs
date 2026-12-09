import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {acceptSection, reopenSection} from './section-review.js';
import {
  acceptTree,
} from './tree-review.js';
import {
  createReviewHarness,
  ownerClaims,
  reviewOwner,
  reviewerClaims,
  reviewReviewer,
} from './review.test-helpers.js';

const harness = createReviewHarness('review-invalidation');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup();
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

describe.skipIf(!TEST_DATABASE_URL)('tree review invalidation', () => {
  it('invalidates an accepted section and tree on content change and stays changed after undo', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'original');
    await harness.accept(tree);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });

    await harness.setSummary(tree, 'changed');
    expect(await harness.state(tree)).toBe('changed');

    const events = await pool.query<{transition: string}>(
      `SELECT transition FROM tree_review_events
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(events.rows.map((event) => event.transition)).toContain('changed');
    const changedCount = events.rows.filter(
      (event) => event.transition === 'changed',
    ).length;
    expect(changedCount).toBe(1);

    const invalidated = await pool.query<{
      acceptance_invalidated_at: string | null;
    }>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(invalidated.rows[0]?.acceptance_invalidated_at).not.toBeNull();

    await harness.setSummary(tree, 'original');
    expect(await harness.state(tree)).toBe('changed');
    const afterUndo = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_review_events
        WHERE tree_document_id = $1 AND transition = 'changed'`,
      [tree.documentId],
    );
    expect(afterUndo.rows[0]?.count).toBe('1');
    const stillInvalidated = await pool.query<{
      acceptance_invalidated_at: string | null;
    }>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(stillInvalidated.rows[0]?.acceptance_invalidated_at).not.toBeNull();
  });

  it('queues and drains no-history content stores', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'original accepted');
    await harness.accept(tree);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });

    await harness.setSummary(tree, 'changed without history', {
      history: false,
    });
    expect(await harness.state(tree)).toBe('changed');
    const changed = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_review_events
        WHERE tree_document_id = $1 AND transition = 'changed'`,
      [tree.documentId],
    );
    expect(changed.rows[0]?.count).toBe('1');
    const invalidated = await pool.query<{
      acceptance_invalidated_at: string | null;
    }>(
      `SELECT acceptance_invalidated_at FROM document_trees
        WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(invalidated.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    const pending = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_content_invalidations
        WHERE tree_document_id = $1 AND processed_at IS NULL`,
      [tree.documentId],
    );
    expect(pending.rows[0]?.count).toBe('0');
  });

  it('drains an unprocessed invalidation before tree acceptance', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'accepted before failure');
    await harness.accept(tree);
    const signoffsBefore = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_section_signoffs
        WHERE tree_document_id = $1`,
      [tree.documentId],
    );
    await pool.query(
      `INSERT INTO tree_content_invalidations
         (id, content_document_id, tree_document_id, node_id, actor_id,
          actor_name, section_digest)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        tree.contentDocumentId,
        tree.documentId,
        tree.overviewNodeId,
        'failed-drain',
        'Failed drain',
        'sha256:unprocessed-edit',
      ],
    );

    await expect(
      acceptTree({
        documentId: tree.documentId,
        actor: reviewOwner,
        claims: ownerClaims,
      }),
    ).rejects.toMatchObject({status: 409, code: 'RequirementsNotMet'});
    expect(await harness.state(tree)).toBe('changed');
    const signoffs = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_section_signoffs
        WHERE tree_document_id = $1`,
      [tree.documentId],
    );
    expect(signoffs.rows[0]?.count).toBe(signoffsBefore.rows[0]?.count);
    const pending = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_content_invalidations
        WHERE tree_document_id = $1 AND processed_at IS NULL`,
      [tree.documentId],
    );
    expect(pending.rows[0]?.count).toBe('0');
  });

  it('does not append changed evidence before the section is accepted', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'not yet accepted');
    const events = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_review_events
        WHERE tree_document_id = $1 AND transition = 'changed'`,
      [tree.documentId],
    );
    expect(events.rows[0]?.count).toBe('0');
    expect(await harness.state(tree)).toBe('draft');
  });
});
