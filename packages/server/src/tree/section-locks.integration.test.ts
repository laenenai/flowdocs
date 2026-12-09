import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {reviewManifest, reviewOwner} from './review.test-helpers.js';
import {
  authorClaims,
  createReviewHarness,
  ownerClaims,
  reviewAuthor,
  reviewEditor,
} from './review.test-helpers.js';
import type {TreeClaims} from './claims.js';
import {setSectionBlockLock} from './section-locks.js';

const harness = createReviewHarness('section-locks');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup((id) => {
    const manifest = reviewManifest(id);
    manifest.acl.locksmith = {
      label: 'Locksmith',
      capabilities: ['read', 'comment', 'edit'],
    };
    manifest.sectionTypes.overview!.blocks.push({
      key: 'policy',
      type: 'paragraph',
      label: 'Policy',
      required: false,
      readonly: true,
      initialText: 'Fixed policy text.',
    });
    manifest.sectionTypes.overview!.lockOverrideRoles = ['locksmith'];
    return manifest;
  });
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

async function blockIdByKey(
  documentId: string,
  nodeId: string,
  blockKey: string,
): Promise<string> {
  const result = await pool.query<{block_id: string}>(
    `SELECT block_id FROM tree_section_blocks
      WHERE tree_document_id = $1 AND node_id = $2 AND block_key = $3`,
    [documentId, nodeId, blockKey],
  );
  return result.rows[0]!.block_id;
}

function lockInput(
  tree: {documentId: string; overviewNodeId: string},
  blockId: string,
  claims: TreeClaims,
  actor: {id: string; name: string},
) {
  return {
    documentId: tree.documentId,
    nodeId: tree.overviewNodeId,
    blockId,
    actor,
    claims,
  };
}

function namedLocksmithClaims(tree: {
  overviewNodeId: string;
}): TreeClaims {
  return {
    role: 'viewer',
    scope: 'tree-wide',
    binding: {},
    nodeRoles: {[tree.overviewNodeId]: ['locksmith']},
  };
}

describe.skipIf(!TEST_DATABASE_URL)('tree section block locks', () => {
  it('locks and unlocks a readonly block, appends events, and invalidates acceptance', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    await harness.accept(tree);
    const blockId = await blockIdByKey(
      tree.documentId,
      tree.overviewNodeId,
      'policy',
    );

    const locked = await setSectionBlockLock({
      ...lockInput(tree, blockId, ownerClaims, reviewOwner),
      locked: true,
      reason: 'Freeze the policy clause',
    });
    expect(locked.blocks.find((block) => block.blockId === blockId)?.locked).toBe(
      true,
    );
    const afterLock = await pool.query<{action: string}>(
      `SELECT action FROM tree_section_block_lock_events
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(afterLock.rows.map((row) => row.action)).toEqual(['lock']);
    expect(await harness.state(tree)).toBe('changed');

    const unlocked = await setSectionBlockLock({
      ...lockInput(tree, blockId, ownerClaims, reviewOwner),
      locked: false,
      reason: 'Policy updated',
    });
    expect(
      unlocked.blocks.find((block) => block.blockId === blockId)?.locked,
    ).toBe(false);
    const afterUnlock = await pool.query<{action: string}>(
      `SELECT action FROM tree_section_block_lock_events
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(afterUnlock.rows.map((row) => row.action)).toEqual([
      'lock',
      'unlock',
    ]);
  });

  it('appends a durable review stream event and publishes a lock transition', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    await harness.accept(tree);
    const blockId = await blockIdByKey(
      tree.documentId,
      tree.overviewNodeId,
      'policy',
    );
    const notifications: Array<{invalidateRooms?: boolean}> = [];
    tree.bus.subscribe((notification) => notifications.push(notification));

    await setSectionBlockLock({
      ...lockInput(tree, blockId, ownerClaims, reviewOwner),
      locked: true,
      deps: {bus: tree.bus},
    });

    const rows = await pool.query<{review_only: boolean; type: string}>(
      `SELECT review_only, type FROM document_tree_events
        WHERE document_id = $1 ORDER BY event_seq DESC LIMIT 1`,
      [tree.documentId],
    );
    expect(rows.rows[0]).toMatchObject({
      review_only: true,
      type: 'tree.changed',
    });
    expect(notifications).toEqual([
      expect.objectContaining({invalidateRooms: false}),
    ]);
  });

  it('denies unlock to a role outside lockOverrideRoles', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    await harness.accept(tree);
    const blockId = await blockIdByKey(
      tree.documentId,
      tree.overviewNodeId,
      'policy',
    );

    await expect(
      setSectionBlockLock({
        ...lockInput(tree, blockId, authorClaims, reviewEditor),
        locked: false,
      }),
    ).rejects.toMatchObject({status: 403});
  });

  it('allows unlock to a custom role named in lockOverrideRoles', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    await harness.accept(tree);
    const blockId = await blockIdByKey(
      tree.documentId,
      tree.overviewNodeId,
      'policy',
    );

    const unlocked = await setSectionBlockLock({
      ...lockInput(tree, blockId, namedLocksmithClaims(tree), reviewEditor),
      locked: false,
    });
    expect(
      unlocked.blocks.find((block) => block.blockId === blockId)?.locked,
    ).toBe(false);
    expect(
      unlocked.blocks.find((block) => block.blockId === blockId)?.canUnlock,
    ).toBe(true);
  });

  it('rejects a lock on a non-readonly block or an unknown block', async () => {
    const tree = await harness.newTree();
    const writableBlockId = await blockIdByKey(
      tree.documentId,
      tree.overviewNodeId,
      'summary',
    );

    await expect(
      setSectionBlockLock({
        ...lockInput(tree, randomUUID(), ownerClaims, reviewAuthor),
        locked: true,
      }),
    ).rejects.toMatchObject({status: 404});
    await expect(
      setSectionBlockLock({
        ...lockInput(tree, writableBlockId, ownerClaims, reviewAuthor),
        locked: true,
      }),
    ).rejects.toMatchObject({status: 409});
  });
});
