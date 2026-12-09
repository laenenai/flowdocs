import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import {addTreeNode, removeTreeNode, renameTreeNode, transactTreeMove} from './authoring.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {
  createReviewHarness,
  ownerClaims,
  authorClaims,
  reviewAuthor,
  reviewEditor,
  reviewOwner,
  reviewReviewer,
  reviewerClaims,
  reviewManifest,
} from './review.test-helpers.js';
import {getTreeRequirements} from './requirements.js';
import {
  acceptTree,
  deriveTreeReviewState,
  reopenTree,
  returnTree,
} from './tree-review.js';

const harness = createReviewHarness('tree-review');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup();
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

type DeriveSection = {
  review: 'required' | 'optional' | 'none';
  state: 'draft' | 'submitted' | 'accepted' | 'returned' | 'changed';
  blockingChecksPass: boolean;
};

function section(
  review: DeriveSection['review'],
  state: DeriveSection['state'],
  blockingChecksPass = true,
): DeriveSection {
  return {review, state, blockingChecksPass};
}

describe.skipIf(!TEST_DATABASE_URL)('tree review aggregate', () => {
  it('derives draft, in_review, accepted, and returned from required sections only', () => {
    expect(
      deriveTreeReviewState({
        sections: [section('required', 'draft'), section('optional', 'accepted')],
        events: [],
      }),
    ).toBe('draft');
    expect(
      deriveTreeReviewState({
        sections: [section('required', 'submitted'), section('optional', 'draft')],
        events: [],
      }),
    ).toBe('in_review');
    expect(
      deriveTreeReviewState({
        sections: [section('required', 'accepted'), section('optional', 'draft')],
        events: [],
      }),
    ).toBe('accepted');
    expect(
      deriveTreeReviewState({
        sections: [section('required', 'returned')],
        events: [],
      }),
    ).toBe('returned');
  });

  it('never derives accepted when a blocking check fails', () => {
    expect(
      deriveTreeReviewState({
        sections: [section('required', 'accepted', false)],
        events: [],
      }),
    ).toBe('draft');
  });

  it('never derives beyond draft for a tree with no required sections', () => {
    expect(
      deriveTreeReviewState({
        sections: [section('optional', 'accepted'), section('none', 'draft')],
        events: [],
      }),
    ).toBe('draft');
  });

  it('lets the latest tree transition override section states', () => {
    const accepted = [section('required', 'accepted')];
    const events = [
      {
        seq: 1,
        nodeIds: ['n1'],
        transition: 'tree_return' as const,
        fromState: 'accepted',
        toState: 'returned',
        actorId: 'a',
        actorName: 'A',
        reason: 'No',
        createdAt: new Date(0).toISOString(),
      },
    ];
    expect(deriveTreeReviewState({sections: accepted, events})).toBe('returned');
    expect(
      deriveTreeReviewState({
        sections: accepted,
        events: [{...events[0]!, transition: 'tree_reopen'}],
      }),
    ).toBe('draft');
  });

  it('accepts a tree only once every required section is accepted', async () => {
    const tree = await harness.newTree();
    await expect(
      acceptTree({
        documentId: tree.documentId,
        actor: reviewOwner,
        claims: ownerClaims,
      }),
    ).rejects.toMatchObject({status: 409});

    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);

    await expect(
      acceptTree({
        documentId: tree.documentId,
        actor: reviewOwner,
        claims: ownerClaims,
        reason: 'Looks complete',
      }),
    ).resolves.toEqual({state: 'accepted'});

    const row = await pool.query<{
      accepted_at: string | null;
      acceptance_invalidated_at: string | null;
    }>(
      `SELECT accepted_at, acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(row.rows[0]?.accepted_at).not.toBeNull();
    expect(row.rows[0]?.acceptance_invalidated_at).toBeNull();
    const events = await pool.query<{transition: string}>(
      `SELECT transition FROM tree_review_events
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(events.rows.map((event) => event.transition)).toContain('tree_accept');
  });

  it('invalidates derived acceptance when an optional sibling is renamed', async () => {
    const tree = await harness.newTreeWithManifest((id) => {
      const manifest = reviewManifest(id);
      manifest.tree.root.children = [
        ...(manifest.tree.root.children ?? []),
        {
          key: 'note',
          type: 'note',
          label: 'Note',
          authoring: {presence: 'optional', initial: 'included'},
          children: [],
        },
      ];
      return manifest;
    });
    const noteId = tree.placementMap.note;
    expect(noteId).toBeTruthy();
    await harness.setSummary(tree, 'Ready for derived approval');
    await harness.accept(tree);

    const before = await getTreeRequirements({
      documentId: tree.documentId,
      actor: reviewReviewer,
      claims: reviewerClaims,
    });
    expect(before.state).toBe('accepted');
    const initial = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(initial.rows[0]?.acceptance_invalidated_at).toBeNull();

    await renameTreeNode({
      documentId: tree.documentId,
      baseVersion: tree.treeVersion,
      nodeId: noteId!,
      label: 'Renamed note',
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
    });

    const invalidated = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(invalidated.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    const after = await getTreeRequirements({
      documentId: tree.documentId,
      actor: reviewReviewer,
      claims: reviewerClaims,
    });
    expect(after.state).not.toBe('accepted');
  });

  it('requires manage_tree to accept a tree', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await expect(
      acceptTree({
        documentId: tree.documentId,
        actor: reviewEditor,
        claims: authorClaims,
      }),
    ).rejects.toMatchObject({status: 403, code: 'ManageTreeRequired'});
  });

  it('invalidates tree acceptance on a structural move without invalidating unrelated accepted sections', async () => {
    const tree = await harness.newTree();
    const added = await addTreeNode({
      documentId: tree.documentId,
      baseVersion: tree.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      parentId: tree.rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 1,
    });
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });
    expect(await harness.state(tree)).toBe('accepted');

    await transactTreeMove({
      documentId: tree.documentId,
      baseVersion: added.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      nodeId: added.node.id,
      parentId: tree.rootId,
      position: 0,
    });

    const row = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(row.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    expect(await harness.state(tree)).toBe('accepted');
  });

  it('never derives accepted for a structurally invalidated tree', () => {
    expect(
      deriveTreeReviewState({
        sections: [section('required', 'accepted')],
        events: [],
        acceptanceInvalidated: true,
      }),
    ).toBe('draft');
  });

  it('invalidates an accepted moved section and the tree', async () => {
    const tree = await harness.newTree();
    const note = await addTreeNode({
      documentId: tree.documentId,
      baseVersion: tree.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      parentId: tree.rootId,
      sectionTypeKey: 'note',
      placementKey: null,
      position: 1,
    });
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await harness.accept(tree, note.node.id);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });
    expect(await harness.state(tree, note.node.id)).toBe('accepted');

    await transactTreeMove({
      documentId: tree.documentId,
      baseVersion: note.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      nodeId: note.node.id,
      parentId: tree.rootId,
      position: 0,
    });

    expect(await harness.state(tree, note.node.id)).toBe('changed');
    const row = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(row.rows[0]?.acceptance_invalidated_at).not.toBeNull();
  });

  it('records changed evidence for an accepted removed section', async () => {
    const tree = await harness.newTree();
    const note = await addTreeNode({
      documentId: tree.documentId,
      baseVersion: tree.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      parentId: tree.rootId,
      sectionTypeKey: 'note',
      placementKey: null,
      position: 1,
    });
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await harness.accept(tree, note.node.id);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });

    await removeTreeNode({
      documentId: tree.documentId,
      baseVersion: note.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      nodeId: note.node.id,
    });

    const events = await pool.query<{transition: string}>(
      `SELECT transition FROM tree_review_events
        WHERE tree_document_id = $1 AND node_ids @> ARRAY[$2]::text[]
        ORDER BY seq`,
      [tree.documentId, note.node.id],
    );
    expect(events.rows.map((event) => event.transition)).toContain('changed');
    const row = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(row.rows[0]?.acceptance_invalidated_at).not.toBeNull();
  });

  it('invalidates tree acceptance when a node is added', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });

    await addTreeNode({
      documentId: tree.documentId,
      baseVersion: tree.treeVersion,
      actor: reviewAuthor,
      claims: ownerClaims,
      bus: tree.bus,
      parentId: tree.rootId,
      sectionTypeKey: 'note',
      placementKey: null,
      position: 1,
    });

    const row = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(row.rows[0]?.acceptance_invalidated_at).not.toBeNull();
  });

  it('returns a tree with required node ids and a reason, invalidating acceptance', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });

    await expect(
      returnTree({
        documentId: tree.documentId,
        nodeIds: [],
        actor: reviewOwner,
        claims: ownerClaims,
        reason: 'No',
      }),
    ).rejects.toMatchObject({status: 422, code: 'TreeReviewSectionInvalid'});

    await expect(
      returnTree({
        documentId: tree.documentId,
        nodeIds: [tree.overviewNodeId],
        actor: reviewOwner,
        claims: ownerClaims,
        reason: '   ',
      }),
    ).rejects.toMatchObject({status: 422, code: 'ReasonRequired'});

    await expect(
      returnTree({
        documentId: tree.documentId,
        nodeIds: [tree.overviewNodeId],
        actor: reviewOwner,
        claims: ownerClaims,
        reason: 'Fix the summary',
      }),
    ).resolves.toEqual({state: 'returned'});

    const row = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(row.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    const events = await pool.query<{transition: string; reason: string | null}>(
      `SELECT transition, reason FROM tree_review_events
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(events.rows.at(-1)).toEqual({
      transition: 'tree_return',
      reason: 'Fix the summary',
    });
  });

  it('reopens only an accepted tree, invalidating acceptance', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for tree approval');
    await harness.accept(tree);
    await expect(
      reopenTree({
        documentId: tree.documentId,
        actor: reviewOwner,
        claims: ownerClaims,
        reason: 'Before acceptance',
      }),
    ).rejects.toMatchObject({status: 409, code: 'TreeNotAccepted'});

    await acceptTree({
      documentId: tree.documentId,
      actor: reviewOwner,
      claims: ownerClaims,
    });
    await expect(
      reopenTree({
        documentId: tree.documentId,
        actor: reviewOwner,
        claims: ownerClaims,
        reason: 'New evidence',
      }),
    ).resolves.toEqual({state: 'changed'});

    const real = await pool.query<{acceptance_invalidated_at: string | null}>(
      `SELECT acceptance_invalidated_at
         FROM document_trees WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(real.rows[0]?.acceptance_invalidated_at).not.toBeNull();
    const events = await pool.query<{transition: string}>(
      `SELECT transition FROM tree_review_events
        WHERE tree_document_id = $1 ORDER BY seq`,
      [tree.documentId],
    );
    expect(events.rows.at(-1)?.transition).toBe('tree_reopen');
  });

  it('rejects every tree transition in a tree with no workflow', async () => {
    const records = await ensureBuiltInTreeTemplates();
    const documentId = randomUUID();
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      const created = await instantiateTree({
        id: documentId,
        bucket: 'default',
        key: `tree-review-blank/${documentId}`,
        title: 'Blank tree',
        owner: reviewOwner,
        actor: reviewAuthor,
        template: records.blankTree,
        bus,
      });
      await expect(
        acceptTree({
          documentId,
          actor: reviewOwner,
          claims: ownerClaims,
        }),
      ).rejects.toMatchObject({status: 409});
      await expect(
        returnTree({
          documentId,
          nodeIds: [created.rootId],
          actor: reviewOwner,
          claims: ownerClaims,
          reason: 'No',
        }),
      ).rejects.toMatchObject({status: 409});
      await expect(
        reopenTree({
          documentId,
          actor: reviewOwner,
          claims: ownerClaims,
          reason: 'No',
        }),
      ).rejects.toMatchObject({status: 409});
    } finally {
      const content = await pool.query<{content_document_id: string}>(
        `SELECT content_document_id FROM document_nodes
          WHERE document_id = $1 AND content_document_id IS NOT NULL`,
        [documentId],
      );
      await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = $1', [documentId]);
      await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = $1', [documentId]);
      await pool.query('DELETE FROM document_tree_events WHERE document_id = $1', [documentId]);
      await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = $1', [documentId]);
      await pool.query('DELETE FROM document_nodes WHERE document_id = $1', [documentId]);
      await pool.query('DELETE FROM document_trees WHERE document_id = $1', [documentId]);
      await pool.query('DELETE FROM documents WHERE id = $1 OR id = ANY($2::text[])', [
        documentId,
        content.rows.map((row) => row.content_document_id),
      ]);
      await bus.stop();
    }
  });

  it('has no tree submit transition', async () => {
    const module = await import('./tree-review.js');
    expect('submitTree' in module).toBe(false);
    expect(Object.keys(module)).not.toContain('submitTree');
  });
});
