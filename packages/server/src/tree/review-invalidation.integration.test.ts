import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {
  acceptTree,
} from './tree-review.js';
import {
  createReviewHarness,
  ownerClaims,
  reviewOwner,
} from './review-test-fixtures.js';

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
