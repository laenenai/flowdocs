import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db.js';
import {
  createReviewHarness,
  ownerClaims,
  reviewManifest,
  reviewOwner,
  reviewReviewer,
  reviewerClaims,
} from './review.test-helpers.js';
import type {ReviewFixture} from './review.test-helpers.js';
import {
  approveErasure,
  createLegalHold,
  loadErasureRequestHash,
  requestErasure,
  releaseLegalHold,
} from './privacy.js';
import {acceptSection} from './section-review.js';
import {setSectionBlockLock} from './section-locks.js';
import {renameSectionTitle} from './authoring.js';
import {createTreeRoomInvalidator, registerTreeRoomInvalidator} from './connection-invalidator.js';
import {listTreeContentDocumentIds, loadTreeEventHead, loadTreeRoomEventHead, loadTreeRows} from './tree-db.js';

const harness = createReviewHarness('review-erasure');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup((id) => {
    const manifest = reviewManifest(id);
    manifest.sectionTypes.overview!.blocks.push({
      key: 'policy',
      type: 'paragraph',
      label: 'Policy',
      required: false,
      readonly: true,
      initialText: 'Fixed policy text.',
    });
    return manifest;
  });
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

function ownerAccess(tree: ReviewFixture): AccessClaims {
  return {
    actor: {id: 'review-erasure-owner', name: 'Review Erasure Owner'},
    bucket: 'default',
    prefix: '',
    role: 'owner',
    treeGrants: [
      {
        treeId: tree.documentId,
        bucket: 'default',
        prefix: '',
        role: 'owner',
      },
    ],
  };
}

async function requestAndApproveErasure(tree: ReviewFixture): Promise<void> {
  const request = await requestErasure({
    resourceKind: 'tree-content',
    resourceLocator: tree.contentDocumentId,
    idempotencyKey: randomUUID(),
    reasonCode: 'legal-erasure',
    claims: ownerAccess(tree),
  });
  const expectedRequestHash = await loadErasureRequestHash(request.erasureId);
  await approveErasure({
    erasureId: request.erasureId,
    administrator: {id: 'privacy-admin', name: 'Privacy Administrator'},
    expectedRequestHash,
  });
}

async function acceptedTree(): Promise<ReviewFixture> {
  const tree = await harness.newTree();
  await harness.setSummary(tree, 'Ready for audit');
  await harness.submit(tree);
  await acceptSection({
    documentId: tree.documentId,
    nodeId: tree.overviewNodeId,
    expectedDigest: await harness.digest(tree),
    actor: reviewReviewer,
    claims: reviewerClaims,
    reason: 'Accepted for audit',
  });
  return tree;
}

describe.skipIf(!TEST_DATABASE_URL)('tree review evidence erasure', () => {
  it('keeps review evidence but redacts reason and decision context', async () => {
    const tree = await acceptedTree();
    const policy = await pool.query<{block_id: string}>(
      `SELECT block_id FROM tree_section_blocks
        WHERE tree_document_id = $1 AND node_id = $2 AND block_key = 'policy'`,
      [tree.documentId, tree.overviewNodeId],
    );
    await setSectionBlockLock({
      documentId: tree.documentId,
      nodeId: tree.overviewNodeId,
      blockId: policy.rows[0]!.block_id,
      locked: true,
      actor: reviewOwner,
      claims: ownerClaims,
      reason: 'Freeze the audit clause',
    });
    await pool.query(
      `INSERT INTO tree_review_events
         (tree_document_id, node_ids, transition, from_state, to_state,
          guard_results, decision_context, actor_id, actor_name, reason)
       VALUES ($1, $2::text[], 'changed', 'accepted', 'changed',
               '{}'::jsonb, $3::jsonb, 'explicit-actor', 'Explicit Actor',
               'Explicit change reason')`,
      [
        tree.documentId,
        [tree.overviewNodeId],
        JSON.stringify({digest: 'a'.repeat(64), note: 'sensitive context'}),
      ],
    );
    const before = await pool.query<{
      decision: string;
      digest: string;
      actor_id: string;
      reason: string | null;
    }>(
      `SELECT decision, digest, actor_id, reason
         FROM tree_section_signoffs
        WHERE tree_document_id = $1
        ORDER BY seq`,
      [tree.documentId],
    );
    const beforeEvents = await pool.query<{
      transition: string;
      actor_id: string;
      decision_context: unknown;
    }>(
      `SELECT transition, actor_id, decision_context
         FROM tree_review_events
        WHERE tree_document_id = $1
        ORDER BY seq`,
      [tree.documentId],
    );
    const beforeLocks = await pool.query<{
      action: string;
      actor_id: string;
      actor_name: string;
      block_id: string;
      node_id: string;
      reason: string | null;
    }>(
      `SELECT action, actor_id, actor_name, block_id, node_id, reason
         FROM tree_section_block_lock_events
        WHERE tree_document_id = $1
        ORDER BY seq`,
      [tree.documentId],
    );
    expect(before.rows.length).toBeGreaterThan(0);
    expect(beforeLocks.rows).toHaveLength(1);
    expect(beforeEvents.rows.some((row) => row.decision_context !== null)).toBe(
      true,
    );
    const registered = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_artifact_copies
        WHERE tree_document_id = $1 AND available
          AND copy_kind IN ('signoff', 'review-event', 'block-lock')`,
      [tree.documentId],
    );
    expect(Number(registered.rows[0]?.count)).toBe(
      before.rows.length + beforeEvents.rows.length + beforeLocks.rows.length,
    );

    await requestAndApproveErasure(tree);

    const after = await pool.query<{
      decision: string;
      digest: string;
      actor_id: string;
      reason: string | null;
    }>(
      `SELECT decision, digest, actor_id, reason
         FROM tree_section_signoffs
        WHERE tree_document_id = $1
        ORDER BY seq`,
      [tree.documentId],
    );
    expect(after.rows).toHaveLength(before.rows.length);
    expect(after.rows).toMatchObject(
      before.rows.map((row) => ({
        decision: row.decision,
        digest: row.digest,
        actor_id: row.actor_id,
        reason: null,
      })),
    );

    const afterEvents = await pool.query<{
      transition: string;
      actor_id: string;
      reason: string | null;
      decision_context: unknown;
    }>(
      `SELECT transition, actor_id, reason, decision_context
         FROM tree_review_events
        WHERE tree_document_id = $1
        ORDER BY seq`,
      [tree.documentId],
    );
    expect(afterEvents.rows).toHaveLength(beforeEvents.rows.length);
    expect(
      afterEvents.rows.every(
        (row) => row.reason === null && row.decision_context === null,
      ),
    ).toBe(true);
    expect(afterEvents.rows.map((row) => row.transition)).toEqual(
      beforeEvents.rows.map((row) => row.transition),
    );
    expect(afterEvents.rows.map((row) => row.actor_id)).toEqual(
      beforeEvents.rows.map((row) => row.actor_id),
    );

    const afterLocks = await pool.query<{
      action: string;
      actor_id: string;
      actor_name: string;
      block_id: string;
      node_id: string;
      reason: string | null;
    }>(
      `SELECT action, actor_id, actor_name, block_id, node_id, reason
         FROM tree_section_block_lock_events
        WHERE tree_document_id = $1
        ORDER BY seq`,
      [tree.documentId],
    );
    expect(afterLocks.rows).toHaveLength(beforeLocks.rows.length);
    expect(afterLocks.rows).toMatchObject(
      beforeLocks.rows.map((row) => ({
        action: row.action,
        actor_id: row.actor_id,
        actor_name: row.actor_name,
        block_id: row.block_id,
        node_id: row.node_id,
        reason: null,
      })),
    );

    const explicit = await pool.query<{
      node_ids: string[];
      actor_id: string;
      actor_name: string;
      reason: string | null;
      decision_context: unknown;
    }>(
      `SELECT node_ids, actor_id, actor_name, reason, decision_context
         FROM tree_review_events
        WHERE tree_document_id = $1 AND actor_id = 'explicit-actor'`,
      [tree.documentId],
    );
    expect(explicit.rows).toEqual([
      {
        node_ids: [tree.overviewNodeId],
        actor_id: 'explicit-actor',
        actor_name: 'Explicit Actor',
        reason: null,
        decision_context: null,
      },
    ]);
  });

  it('blocks erasure under a legal hold and keeps the evidence intact', async () => {
    const tree = await acceptedTree();
    const hold = await createLegalHold({
      scopeKind: 'tree',
      scopeId: tree.documentId,
      reasonCode: 'litigation',
      authority: 'Legal Department',
      creator: {id: 'legal-hold-creator', name: 'Counsel'},
      reviewAfter: new Date(Date.now() + 86_400_000),
    });
    try {
      await expect(requestAndApproveErasure(tree)).rejects.toThrow(
        /legal hold/i,
      );
      const signoffs = await pool.query<{count: string}>(
        `SELECT count(*)::text AS count FROM tree_section_signoffs
          WHERE tree_document_id = $1`,
        [tree.documentId],
      );
      expect(signoffs.rows[0]?.count).toBe('1');
      const reasons = await pool.query<{reason: string | null}>(
        `SELECT reason FROM tree_section_signoffs
          WHERE tree_document_id = $1`,
        [tree.documentId],
      );
      expect(reasons.rows[0]?.reason).toBe('Accepted for audit');
    } finally {
      await releaseLegalHold({
        holdId: hold.holdId,
        administrator: {id: 'privacy-admin', name: 'Privacy Administrator'},
      });
    }
  });

  it('approves erasure when the newest tree event is a label-only title rename', async () => {
    const tree = await harness.newTree();
    const overview = (await loadTreeRows(tree.documentId)).find(
      (row) => row.id === tree.overviewNodeId,
    )!;
    expect(overview.contentDocumentId).not.toBeNull();

    const closed: string[] = [];
    const invalidator = createTreeRoomInvalidator({
      closeConnections: (documentId) => closed.push(documentId),
      listTreeContentDocumentIds,
      // Mirrors production: the room fence reads the room head.
      loadTreeEventHead: (treeId) => loadTreeRoomEventHead([treeId]),
      now: Date.now,
      reconciliationMs: 60_000,
    });
    const unregister = registerTreeRoomInvalidator(invalidator);
    try {
      const renamed = await renameSectionTitle({
        documentId: tree.documentId,
        baseVersion: tree.treeVersion,
        actor: reviewOwner,
        claims: ownerClaims,
        bus: tree.bus,
        nodeId: tree.overviewNodeId,
        contentDocumentId: overview.contentDocumentId!,
        label: 'Renamed overview',
      });
      expect(renamed.treeVersion).toBe(tree.treeVersion + 1);
      // The full SSE cursor advances, but the room fence must not.
      expect(await loadTreeEventHead([tree.documentId])).toBeGreaterThan(
        await loadTreeRoomEventHead([tree.documentId]),
      );

      await expect(requestAndApproveErasure(tree)).resolves.toBeUndefined();
      expect(closed).toEqual(
        expect.arrayContaining([overview.contentDocumentId!]),
      );
    } finally {
      unregister();
      invalidator.close();
    }
  });
});
