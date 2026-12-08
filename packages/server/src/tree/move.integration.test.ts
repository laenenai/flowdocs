// Real-Postgres coverage for the owner-only tree move: version conflict,
// sibling reindex, cycle rejection, event-log append, and the bus wake-up.
//
// Gating: the suite only runs with TEST_DATABASE_URL set; CI applies the
// migrations first.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {createTree, insertNode} from './tree-db.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';

import type {NodeAcl} from './types.js';
import type {TreeSnapshotState} from './snapshot.js';

const actor: Actor = {id: 'tree-move-actor', name: 'Tree Move Tester'};
const OWNER = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const OWNER_ACL: NodeAcl = {owner: ['read', 'edit', 'manage_tree']};

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-move/${id}`, title],
  );
}

async function pinFixture(documentId: string, rootId: string): Promise<void> {
  const {defaultTree} = await ensureBuiltInTreeTemplates();
  await pool.query(
    `UPDATE document_nodes
        SET content = '{"kind":"document","template":null}'::jsonb,
            section_type_key = 'document',
            placement_key = CASE WHEN id = $2 THEN 'root' ELSE NULL END
      WHERE document_id = $1`,
    [documentId, rootId],
  );
  await pool.query(
    `UPDATE document_trees
        SET template_id = $2, template_version = $3, template_manifest_hash = $4,
            migration_state = 'complete'
      WHERE document_id = $1`,
    [documentId, defaultTree.templateId, defaultTree.version, defaultTree.manifestHash],
  );
  await pool.query(
    `INSERT INTO document_tree_content (content_document_id, tree_document_id)
     SELECT content_document_id, document_id FROM document_nodes
      WHERE document_id = $1 AND content_document_id IS NOT NULL
     ON CONFLICT DO NOTHING`,
    [documentId],
  );
}

describe.skipIf(!TEST_DATABASE_URL)('tree move', () => {
  beforeAll(async () => {
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_tree_events'
          AND column_name = 'event_seq'`,
    );
    expect(
      columns.rows.map((row) => row.column_name),
      'TEST_DATABASE_URL is set but migration 0014 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['event_seq']);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('moves a section, reindexes siblings, appends an event, and wakes the bus', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentA = randomUUID();
    const contentB = randomUUID();
    const contentC = randomUUID();
    const contentAChild = randomUUID();
    const rootId = randomUUID();
    const aId = randomUUID();
    const bId = randomUUID();
    const cId = randomUUID();
    const aChildId = randomUUID();
    const documentIds = [
      documentId,
      contentRoot,
      contentA,
      contentB,
      contentC,
      contentAChild,
    ];

    try {
      await insertDocument(documentId, 'Tree move agreement');
      await insertDocument(contentRoot, 'Root content');
      await insertDocument(contentA, 'A content');
      await insertDocument(contentB, 'B content');
      await insertDocument(contentC, 'C content');
      await insertDocument(contentAChild, 'A child content');

      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Agreement',
          contentDocumentId: contentRoot,
          acl: {owner: ['read', 'edit', 'manage_tree']},
        },
      });
      await insertNode({
        id: aId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'A',
        contentDocumentId: contentA,
        acl: {owner: ['read', 'edit']},
      });
      await insertNode({
        id: bId,
        documentId,
        parentId: rootId,
        position: 1,
        label: 'B',
        contentDocumentId: contentB,
        acl: {owner: ['read', 'edit']},
      });
      await insertNode({
        id: cId,
        documentId,
        parentId: rootId,
        position: 2,
        label: 'C',
        contentDocumentId: contentC,
        acl: {owner: ['read', 'edit']},
      });
      await insertNode({
        id: aChildId,
        documentId,
        parentId: aId,
        position: 0,
        label: 'A child',
        contentDocumentId: contentAChild,
        acl: {owner: ['read', 'edit']},
      });

      await pinFixture(documentId, rootId);

      const bus = new MemoryTreeEventBus();
      await bus.start();
      const wake = vi.fn();
      bus.subscribe(wake);

      const moved = await moveNode(
        {
          documentId,
          nodeId: cId,
          parentId: rootId,
          position: 0,
          baseVersion: 1,
          actor,
          claims: OWNER,
          bus,
        },
      );

      expect(moved.treeVersion).toBe(2);
      expect(moved.node).toMatchObject({
        id: cId,
        parentId: rootId,
        position: 0,
      });
      expect(moved.event).toMatchObject({
        type: 'tree.node.moved',
        treeVersion: 2,
        nodeId: cId,
        parentId: rootId,
        position: 0,
      });
      expect(moved.eventSeq).toEqual(expect.any(Number));
      expect(wake).toHaveBeenCalledWith({
        documentId,
        eventSeq: moved.eventSeq,
        treeVersion: 2,
      });

      const siblings = await pool.query<{
        id: string;
        position: number;
      }>(
        `SELECT id, position
           FROM document_nodes
          WHERE document_id = $1 AND parent_id = $2
          ORDER BY position ASC`,
        [documentId, rootId],
      );
      expect(siblings.rows).toEqual([
        {id: cId, position: 0},
        {id: aId, position: 1},
        {id: bId, position: 2},
      ]);

      const events = await pool.query<{
        event_seq: string | number;
        tree_version: string | number;
        type: string;
        node_id: string;
        position: number;
      }>(
        `SELECT event_seq, tree_version, type, node_id, position
           FROM document_tree_events
          WHERE document_id = $1
          ORDER BY event_seq ASC`,
        [documentId],
      );
      expect(events.rows).toHaveLength(1);
      expect(Number(events.rows[0]!.event_seq)).toBe(moved.eventSeq);
      expect(events.rows[0]).toMatchObject({
        type: 'tree.node.moved',
        node_id: cId,
        position: 0,
      });
      expect(Number(events.rows[0]!.tree_version)).toBe(2);

      // Every version has a snapshot: the backfilled baseline and the
      // frozen post-move structure.
      const snapshots = await pool.query<{
        tree_version: string;
        source: string;
        created_at: Date;
        snapshot: TreeSnapshotState;
      }>(
        `SELECT tree_version, source, created_at, snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1
          ORDER BY tree_version ASC`,
        [documentId],
      );
      expect(snapshots.rows).toHaveLength(2);
      expect(snapshots.rows[0]).toMatchObject({
        tree_version: '1',
        source: 'backfill',
      });
      expect(snapshots.rows[1]).toMatchObject({
        tree_version: '2',
        source: 'mutation',
      });
      const positionsAt = (snapshot: TreeSnapshotState): Map<string, number> =>
        new Map(snapshot.nodes.map((node) => [node.id, node.position]));
      // The baseline froze the pre-move order; the mutation snapshot the
      // moved position and the reindexed siblings.
      expect(positionsAt(snapshots.rows[0]!.snapshot).get(cId)).toBe(2);
      expect(positionsAt(snapshots.rows[1]!.snapshot).get(cId)).toBe(0);
      expect(positionsAt(snapshots.rows[1]!.snapshot).get(aId)).toBe(1);
      expect(positionsAt(snapshots.rows[1]!.snapshot).get(bId)).toBe(2);

      // A no-op move returns the current version and publishes no event.
      wake.mockClear();
      const noop = await moveNode({
        documentId,
        nodeId: cId,
        parentId: rootId,
        position: 0,
        baseVersion: 2,
        actor,
        claims: OWNER,
        bus,
      });
      expect(noop.treeVersion).toBe(2);
      expect(noop.event).toBeUndefined();
      expect(wake).not.toHaveBeenCalled();

      // The no-op move wrote no new version, event, or snapshot; the
      // pre-existing v2 snapshot is untouched.
      const treeRow = await pool.query<{tree_version: string}>(
        `SELECT tree_version
           FROM document_trees
          WHERE document_id = $1`,
        [documentId],
      );
      expect(Number(treeRow.rows[0]!.tree_version)).toBe(2);
      const eventCount = await pool.query<{count: string}>(
        `SELECT count(*)::text AS count
           FROM document_tree_events
          WHERE document_id = $1`,
        [documentId],
      );
      expect(Number(eventCount.rows[0]!.count)).toBe(1);
      const afterNoop = await pool.query<{
        tree_version: string;
        source: string;
        created_at: Date;
      }>(
        `SELECT tree_version, source, created_at
           FROM document_tree_snapshots
          WHERE document_id = $1
          ORDER BY tree_version ASC`,
        [documentId],
      );
      expect(afterNoop.rows).toHaveLength(2);
      expect(afterNoop.rows[1]).toMatchObject({
        tree_version: '2',
        source: 'mutation',
      });
      expect(afterNoop.rows[1]!.created_at).toEqual(
        snapshots.rows[1]!.created_at,
      );

      // A stale base version is rejected before any mutation.
      await expect(
        moveNode({
          documentId,
          nodeId: cId,
          parentId: rootId,
          position: 1,
          baseVersion: 1,
          actor,
          claims: OWNER,
          bus,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: 'TreeVersionConflict',
        details: {currentVersion: 2},
      });

      // A node cannot move under its own descendant.
      await expect(
        moveNode({
          documentId,
          nodeId: aId,
          parentId: aChildId,
          position: 0,
          baseVersion: 2,
          actor,
          claims: OWNER,
          bus,
        }),
      ).rejects.toMatchObject({status: 422, code: 'TreeCycle'});

      // Non-owners cannot move sections in this slice.
      await expect(
        moveNode({
          documentId,
          nodeId: cId,
          parentId: rootId,
          position: 1,
          baseVersion: 2,
          actor,
          claims: {role: 'editor'},
          bus,
        }),
      ).rejects.toMatchObject({status: 403, code: 'TreeForbidden'});

      await bus.stop();
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });

  it('rejects a move that pushes a subtree past the depth limit', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const rootId = randomUUID();
    const contentIds = [contentRoot];
    const documentIds = [documentId, contentRoot];
    const chainIds: string[] = [];
    const subtreeRootId = randomUUID();
    const subtreeChildId = randomUUID();

    try {
      await insertDocument(documentId, 'Deep tree');
      await insertDocument(contentRoot, 'Deep root content');
      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Root',
          contentDocumentId: contentRoot,
          acl: OWNER_ACL,
        },
      });

      // Root plus 14 child nodes puts the deepest chain node at depth 15.
      let parentId = rootId;
      for (let index = 0; index < 14; index += 1) {
        const nodeId = randomUUID();
        const contentId = randomUUID();
        await insertDocument(contentId, `Chain content ${index}`);
        contentIds.push(contentId);
        documentIds.push(contentId);
        await insertNode({
          id: nodeId,
          documentId,
          parentId,
          position: 0,
          label: `Chain ${index}`,
          contentDocumentId: contentId,
          acl: OWNER_ACL,
        });
        chainIds.push(nodeId);
        parentId = nodeId;
      }
      const deepestId = chainIds[chainIds.length - 1]!;

      const subtreeContent = randomUUID();
      const subtreeChildContent = randomUUID();
      await insertDocument(subtreeContent, 'Subtree content');
      await insertDocument(subtreeChildContent, 'Subtree child content');
      contentIds.push(subtreeContent, subtreeChildContent);
      documentIds.push(subtreeContent, subtreeChildContent);

      await insertNode({
        id: subtreeRootId,
        documentId,
        parentId: rootId,
        position: 1,
        label: 'Subtree',
        contentDocumentId: subtreeContent,
        acl: OWNER_ACL,
      });
      await insertNode({
        id: subtreeChildId,
        documentId,
        parentId: subtreeRootId,
        position: 0,
        label: 'Subtree child',
        contentDocumentId: subtreeChildContent,
        acl: OWNER_ACL,
      });

      await pinFixture(documentId, rootId);

      const bus = new MemoryTreeEventBus();
      await bus.start();

      // Subtree height 1 under depth 15 would put the child at depth 17.
      await expect(
        moveNode({
          documentId,
          nodeId: subtreeRootId,
          parentId: deepestId,
          position: 0,
          baseVersion: 1,
          actor,
          claims: OWNER,
          bus,
        }),
      ).rejects.toMatchObject({status: 422, code: 'TreeDepth'});

      // A leaf at depth 16 is still allowed.
      const moved = await moveNode({
        documentId,
        nodeId: subtreeChildId,
        parentId: deepestId,
        position: 0,
        baseVersion: 1,
        actor,
        claims: OWNER,
        bus,
      });
      expect(moved.treeVersion).toBe(2);

      await bus.stop();
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });

  it('writes no baseline, event, or version on a policy-valid no-op move', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentA = randomUUID();
    const rootId = randomUUID();
    const aId = randomUUID();
    const documentIds = [documentId, contentRoot, contentA];

    try {
      await insertDocument(documentId, 'No-op baseline');
      await insertDocument(contentRoot, 'Root content');
      await insertDocument(contentA, 'A content');

      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Agreement',
          contentDocumentId: contentRoot,
          acl: {owner: ['read', 'edit', 'manage_tree']},
        },
      });
      await insertNode({
        id: aId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'A',
        contentDocumentId: contentA,
        acl: {owner: ['read', 'edit']},
      });

      await pinFixture(documentId, rootId);

      const bus = new MemoryTreeEventBus();
      await bus.start();
      const wake = vi.fn();
      bus.subscribe(wake);

      // Same parent, same position: the move is a no-op.
      const noop = await moveNode({
        documentId,
        nodeId: aId,
        parentId: rootId,
        position: 0,
        baseVersion: 1,
        actor,
        claims: OWNER,
        bus,
      });
      expect(noop.treeVersion).toBe(1);
      expect(noop.event).toBeUndefined();
      expect(wake).not.toHaveBeenCalled();

      const treeRow = await pool.query<{tree_version: string}>(
        `SELECT tree_version
           FROM document_trees
          WHERE document_id = $1`,
        [documentId],
      );
      expect(Number(treeRow.rows[0]!.tree_version)).toBe(1);
      const eventCount = await pool.query<{count: string}>(
        `SELECT count(*)::text AS count
           FROM document_tree_events
          WHERE document_id = $1`,
        [documentId],
      );
      expect(Number(eventCount.rows[0]!.count)).toBe(0);
      // No-op commands validate policy but do not even backfill history.
      const snapshots = await pool.query<{tree_version: string; source: string}>(
        `SELECT tree_version, source
           FROM document_tree_snapshots
          WHERE document_id = $1`,
        [documentId],
      );
      expect(snapshots.rows).toEqual([]);

      await bus.stop();
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });
});
