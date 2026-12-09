// Real-Postgres coverage for the owner-facing history reads: the version
// list with cursor pagination, and one version's exact snapshot plus its
// diff from the current tree.
//
// Gating: the suite only runs with TEST_DATABASE_URL set; CI applies the
// migrations first.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {treeChanged} from './events.js';
import {listTreeHistory, loadTreeVersionDetail} from './history.js';
import {moveNode} from './move.js';
import type {TreeSnapshotState} from './snapshot.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {createTree, insertNode} from './tree-db.js';
import type {NodeAcl, TreeEvent} from './types.js';
import {
  buildCurrentTreeSnapshot,
  ensureTreeSnapshot,
  writeTreeStreamEvent,
  writeTreeVersion,
} from './version-writer.js';

const actor: Actor = {id: 'tree-history-actor', name: 'Tree History Tester'};
const OWNER = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const ACL: NodeAcl = {owner: ['read', 'edit', 'manage_tree']};
const AT = '2026-12-08T00:00:00.000Z';
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-history/${id}`, title],
  );
}

async function pinMoveFixture(documentId: string, rootId: string): Promise<void> {
  const {blankTree} = await ensureBuiltInTreeTemplates();
  await pool.query(
    `WITH ranked AS (
       SELECT id, (row_number() OVER (
         PARTITION BY parent_id ORDER BY position, id
       ) - 1)::int AS normalized
         FROM document_nodes
        WHERE document_id = $1
     )
     UPDATE document_nodes AS live
        SET position = ranked.normalized
       FROM ranked
      WHERE live.id = ranked.id`,
    [documentId],
  );
  await pool.query(
    `UPDATE document_nodes
        SET content = '{"kind":"document"}'::jsonb,
            section_type_key = 'section',
            placement_key = CASE WHEN id = $2 THEN 'root' ELSE NULL END
      WHERE document_id = $1`,
    [documentId, rootId],
  );
  await pool.query(
    `UPDATE document_trees
        SET template_id = $2, template_version = $3, template_manifest_hash = $4
      WHERE document_id = $1`,
    [documentId, blankTree.templateId, blankTree.version, blankTree.manifestHash],
  );
  await pool.query(
    `INSERT INTO document_tree_content (content_document_id, tree_document_id)
     SELECT content_document_id, document_id
       FROM document_nodes
      WHERE document_id = $1 AND content_document_id IS NOT NULL
     ON CONFLICT DO NOTHING`,
    [documentId],
  );
}

async function withTransaction<T>(
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Writes one recorded version in a transaction: optional row changes, the
 * version bump, then one event and one snapshot. A restore passes the
 * restored structure explicitly; the rows are Task 5's job.
 */
async function recordVersion(input: {
  documentId: string;
  treeVersion: number;
  source: 'mutation' | 'restore';
  actor: Actor;
  event: TreeEvent;
  snapshot?: TreeSnapshotState;
  run?: (client: PoolClient) => Promise<unknown>;
}): Promise<TreeSnapshotState> {
  return withTransaction(async (client) => {
    if (input.run !== undefined) {
      await input.run(client);
    }
    await client.query(
      `UPDATE document_trees
          SET tree_version = $2, updated_at = now()
        WHERE document_id = $1`,
      [input.documentId, input.treeVersion],
    );
    const snapshot =
      input.snapshot ??
      (await buildCurrentTreeSnapshot(client, input.documentId));
    await writeTreeVersion(client, {
      documentId: input.documentId,
      treeVersion: input.treeVersion,
      source: input.source,
      actor: input.actor,
      event: input.event,
      snapshot,
    });
    return snapshot;
  });
}

describe.skipIf(!TEST_DATABASE_URL)('tree history', () => {
  beforeAll(async () => {
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name
          FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'document_tree_snapshots'
           AND column_name = 'source'`,
    );
    expect(
      columns.rows.map((row) => row.column_name),
      'TEST_DATABASE_URL is set but migration 0015 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['source']);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('lists versions newest first, pages by version, and returns a null page tail', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentA = randomUUID();
    const contentB = randomUUID();
    const rootId = randomUUID();
    const aId = randomUUID();
    const bId = randomUUID();
    const documentIds = [documentId, contentRoot, contentA, contentB];

    try {
      for (const [id, title] of [
        [documentId, 'Tree history agreement'],
        [contentRoot, 'Root content'],
        [contentA, 'A content'],
        [contentB, 'B content'],
      ] as const) {
        await insertDocument(id, title);
      }

      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Agreement',
          contentDocumentId: contentRoot,
          acl: ACL,
        },
      });
      await insertNode({
        id: aId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'A',
        contentDocumentId: contentA,
        acl: ACL,
      });
      await insertNode({
        id: bId,
        documentId,
        parentId: rootId,
        position: 1,
        label: 'B',
        contentDocumentId: contentB,
        acl: ACL,
      });

      await pinMoveFixture(documentId, rootId);
      const baseline = await withTransaction((client) =>
        ensureTreeSnapshot(client, {documentId, treeVersion: 1}),
      );

      const bus = new MemoryTreeEventBus();
      await bus.start();
      await moveNode({
        documentId,
        nodeId: aId,
        parentId: rootId,
        position: 1,
        baseVersion: 1,
        actor,
        claims: OWNER,
        bus,
      });
      await bus.stop();

      // A restore that predates Task 5: only the history rows are written.
      await recordVersion({
        documentId,
        treeVersion: 3,
        source: 'restore',
        actor,
        event: {
          type: 'tree.restored',
          treeVersion: 3,
          restoredFrom: 1,
          at: AT,
        },
        snapshot: baseline,
      });

      const first = await listTreeHistory({documentId, limit: 2});
      expect(first.versions.map((version) => version.treeVersion)).toEqual([
        3, 2,
      ]);
      expect(first.nextBeforeVersion).toBe(2);
      expect(first.versions[0]).toMatchObject({
        source: 'restore',
        actor: {id: actor.id, name: actor.name},
        summary: 'Restored structure from version 1',
        eventType: 'tree.restored',
        nodeId: null,
      });
      expect(first.versions[0]!.createdAt).toMatch(ISO_TIMESTAMP);
      expect(first.versions[1]).toMatchObject({
        source: 'mutation',
        actor: {id: actor.id, name: actor.name},
        summary: 'Moved “A”',
        eventType: 'tree.node.moved',
        nodeId: aId,
      });

      const second = await listTreeHistory({
        documentId,
        limit: 2,
        beforeVersion: 2,
      });
      expect(second.versions.map((version) => version.treeVersion)).toEqual([1]);
      expect(second.nextBeforeVersion).toBeNull();
      expect(second.versions[0]).toMatchObject({
        source: 'mutation',
        actor: null,
        summary: 'Changed the tree',
        eventType: null,
        nodeId: null,
      });
      expect(second.versions[0]!.createdAt).toMatch(ISO_TIMESTAMP);

      // The restore's target is the baseline structure; the current tree is
      // still the moved one, so both versions differ from it the same way.
      const restored = await loadTreeVersionDetail({documentId, version: 3});
      expect(restored).not.toBeNull();
      expect(restored).toMatchObject({
        treeVersion: 3,
        source: 'restore',
        actor: {id: actor.id, name: actor.name},
      });
      expect(restored!.createdAt).toMatch(ISO_TIMESTAMP);
      expect(restored!.snapshot).toMatchObject({kind: 'tree-snapshot', version: 1});
      expect(restored!.diff).toEqual({
        added: [], removed: [], moved: [aId, bId].sort(), renamed: [],
        contentChanged: [], templateChanged: false, policyChanged: [],
        capabilitiesChanged: [],
      });

      const baselineDetail = await loadTreeVersionDetail({
        documentId,
        version: 1,
      });
      expect(baselineDetail!.snapshot).toEqual(baseline);
      expect(baselineDetail!.diff).toEqual(restored!.diff);

      // The current version's detail carries no difference.
      const current = await loadTreeVersionDetail({documentId, version: 2});
      expect(current!.diff).toEqual({
        added: [], removed: [], moved: [], renamed: [], contentChanged: [],
        templateChanged: false, policyChanged: [], capabilitiesChanged: [],
      });

      expect(await loadTreeVersionDetail({documentId, version: 99})).toBeNull();
      expect(
        await loadTreeVersionDetail({documentId: randomUUID(), version: 1}),
      ).toBeNull();
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });

  it('keeps history versions unique and pageable when review events share a version', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentA = randomUUID();
    const contentB = randomUUID();
    const rootId = randomUUID();
    const aId = randomUUID();
    const bId = randomUUID();
    const documentIds = [documentId, contentRoot, contentA, contentB];
    try {
      await insertDocument(documentId, 'Review history');
      await insertDocument(contentRoot, 'Root content');
      await insertDocument(contentA, 'A content');
      await insertDocument(contentB, 'B content');
      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Review history',
          contentDocumentId: contentRoot,
          acl: ACL,
        },
      });
      await insertNode({
        id: aId,
        documentId,
        parentId: rootId,
        position: 0,
        label: 'A',
        contentDocumentId: contentA,
        acl: ACL,
      });
      await insertNode({
        id: bId,
        documentId,
        parentId: rootId,
        position: 1,
        label: 'B',
        contentDocumentId: contentB,
        acl: ACL,
      });
      await pinMoveFixture(documentId, rootId);
      await withTransaction((client) =>
        ensureTreeSnapshot(client, {documentId, treeVersion: 1}),
      );
      const bus = new MemoryTreeEventBus();
      await bus.start();
      await moveNode({
        documentId,
        nodeId: aId,
        parentId: rootId,
        position: 1,
        baseVersion: 1,
        actor,
        claims: OWNER,
        bus,
      });
      await moveNode({
        documentId,
        nodeId: aId,
        parentId: rootId,
        position: 0,
        baseVersion: 2,
        actor,
        claims: OWNER,
        bus,
      });
      await bus.stop();

      // Two review transitions share the structural version. The history
      // join must still return one line per snapshot.
      await withTransaction(async (client) => {
        for (const name of ['reviewer-a', 'reviewer-b']) {
          await writeTreeStreamEvent(client, {
            documentId,
            treeVersion: 3,
            event: treeChanged(3),
            actor: {id: name, name},
            reviewOnly: true,
          });
        }
      });

      const first = await listTreeHistory({documentId, limit: 2});
      expect(first.versions.map((version) => version.treeVersion)).toEqual([
        3, 2,
      ]);
      expect(first.nextBeforeVersion).toBe(2);
      expect(first.versions[0]).toMatchObject({
        eventType: 'tree.node.moved',
      });

      const second = await listTreeHistory({
        documentId,
        limit: 2,
        beforeVersion: 2,
      });
      expect(second.versions.map((version) => version.treeVersion)).toEqual([1]);
      expect(second.nextBeforeVersion).toBeNull();
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });

  it('summarizes node events and diffs the oldest version against the current tree', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentA = randomUUID();
    const contentB = randomUUID();
    const contentC = randomUUID();
    const contentE = randomUUID();
    const rootId = randomUUID();
    const aId = randomUUID();
    const bId = randomUUID();
    const cId = randomUUID();
    const eId = randomUUID();
    const documentIds = [
      documentId,
      contentRoot,
      contentA,
      contentB,
      contentC,
      contentE,
    ];

    try {
      for (const [id, title] of [
        [documentId, 'Tree history diff agreement'],
        [contentRoot, 'Root content'],
        [contentA, 'A content'],
        [contentB, 'B content'],
        [contentC, 'C content'],
        [contentE, 'E content'],
      ] as const) {
        await insertDocument(id, title);
      }

      await createTree({
        documentId,
        root: {
          id: rootId,
          label: 'Agreement',
          contentDocumentId: contentRoot,
          acl: ACL,
        },
      });
      for (const [id, position, label, contentId] of [
        [aId, 0, 'A', contentA],
        [bId, 1, 'B', contentB],
        [cId, 2, 'C', contentC],
      ] as const) {
        await insertNode({
          id,
          documentId,
          parentId: rootId,
          position,
          label,
          contentDocumentId: contentId,
          acl: ACL,
        });
      }

      await pinMoveFixture(documentId, rootId);
      const baseline = await withTransaction((client) =>
        ensureTreeSnapshot(client, {documentId, treeVersion: 1}),
      );

      await recordVersion({
        documentId,
        treeVersion: 2,
        source: 'mutation',
        actor,
        event: {type: 'tree.node.created', treeVersion: 2, nodeId: eId, label: 'E', at: AT},
        run: (client) =>
          insertNode(
            {
              id: eId,
              documentId,
              parentId: rootId,
              position: 3,
              label: 'E',
              contentDocumentId: contentE,
              acl: ACL,
            },
            client,
          ),
      });

      // The rename event records the label the node is losing.
      await recordVersion({
        documentId,
        treeVersion: 3,
        source: 'mutation',
        actor,
        event: {type: 'tree.node.renamed', treeVersion: 3, nodeId: aId, label: 'A', at: AT},
        run: (client) =>
          client.query(
            `UPDATE document_nodes SET label = 'A2', updated_at = now()
              WHERE id = $1`,
            [aId],
          ),
      });

      await recordVersion({
        documentId,
        treeVersion: 4,
        source: 'mutation',
        actor,
        event: {type: 'tree.node.deleted', treeVersion: 4, nodeId: cId, label: 'C', at: AT},
        run: (client) =>
          client.query(`DELETE FROM document_nodes WHERE id = $1`, [cId]),
      });

      await pinMoveFixture(documentId, rootId);
      const bus = new MemoryTreeEventBus();
      await bus.start();
      await moveNode({
        documentId,
        nodeId: bId,
        parentId: aId,
        position: 0,
        baseVersion: 4,
        actor,
        claims: OWNER,
        bus,
      });
      await bus.stop();

      const page = await listTreeHistory({documentId, limit: 10});
      expect(page.nextBeforeVersion).toBeNull();
      expect(
        page.versions.map((version) => [version.treeVersion, version.summary]),
      ).toEqual([
        [5, 'Moved “B”'],
        [4, 'Removed “C”'],
        [3, 'Renamed “A” to “A2”'],
        [2, 'Added “E”'],
        [1, 'Changed the tree'],
      ]);

      // Current -> target: C exists only in the target, E only in the
      // current tree, B moved, and A wears a new label.
      const detail = await loadTreeVersionDetail({documentId, version: 1});
      expect(detail!.snapshot).toEqual(baseline);
      expect(detail!.diff).toEqual({
        added: [cId], removed: [eId], moved: [bId], renamed: [aId],
        contentChanged: [], templateChanged: false, policyChanged: [],
        capabilitiesChanged: [],
      });

      const current = await loadTreeVersionDetail({documentId, version: 5});
      expect(current!.diff).toEqual({
        added: [], removed: [], moved: [], renamed: [], contentChanged: [],
        templateChanged: false, policyChanged: [], capabilitiesChanged: [],
      });
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });
});
