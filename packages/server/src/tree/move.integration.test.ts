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
import {MemoryTreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';

import type {NodeAcl} from './types.js';

const actor: Actor = {id: 'tree-move-actor', name: 'Tree Move Tester'};
const OWNER = {role: 'owner'} as const;
const OWNER_ACL: NodeAcl = {owner: ['read', 'edit', 'manage_tree']};

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-move/${id}`, title],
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
      await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
        documentIds,
      ]);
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
      await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
        documentIds,
      ]);
    }
  });
});
