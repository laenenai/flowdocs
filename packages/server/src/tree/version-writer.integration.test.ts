// Real-Postgres coverage for the transaction-local tree version writer.
//
// The writer must freeze exactly one snapshot per tree version and append
// exactly one audit event, both inside the caller's transaction: committed
// history can never lag the tree it describes.
//
// Gating: the suite only runs with TEST_DATABASE_URL set; CI applies the
// migrations first.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import type {TreeSnapshotState} from './snapshot.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {createTree, insertNode, type Queryable} from './tree-db.js';
import type {TreeEvent} from './types.js';
import {
  buildCurrentTreeSnapshot,
  ensureTreeSnapshot,
  writeTreeVersion,
} from './version-writer.js';

const actor: Actor = {id: 'tree-writer-actor', name: 'Tree Writer Tester'};

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-writer/${id}`, title],
  );
}

type SnapshotRow = {
  tree_version: string;
  source: string;
  snapshot: TreeSnapshotState;
  actor_id: string | null;
  created_at: Date;
};

async function loadSnapshotRows(
  db: Queryable,
  documentId: string,
): Promise<SnapshotRow[]> {
  const result = await db.query<SnapshotRow>(
    `SELECT tree_version, source, snapshot, actor_id, created_at
       FROM document_tree_snapshots
      WHERE document_id = $1
      ORDER BY tree_version ASC`,
    [documentId],
  );
  return result.rows;
}

describe.skipIf(!TEST_DATABASE_URL)('tree version writer', () => {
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

  it('backfills the baseline once and appends one event and snapshot per version', async () => {
    const documentId = randomUUID();
    const contentRoot = randomUUID();
    const contentA = randomUUID();
    const contentB = randomUUID();
    const rootId = randomUUID();
    const aId = randomUUID();
    const bId = randomUUID();
    const documentIds = [documentId, contentRoot, contentA, contentB];

    try {
      await insertDocument(documentId, 'Tree writer agreement');
      await insertDocument(contentRoot, 'Root content');
      await insertDocument(contentA, 'A content');
      await insertDocument(contentB, 'B content');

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

      const {defaultTree} = await ensureBuiltInTreeTemplates();
      await pool.query(
        `UPDATE document_nodes
            SET content = '{"kind":"document"}'::jsonb,
                section_type_key = 'overview',
                placement_key = CASE WHEN id = $2 THEN 'root' ELSE NULL END
          WHERE document_id = $1`,
        [documentId, rootId],
      );
      await pool.query(
        `UPDATE document_trees
            SET template_id = $2, template_version = $3, template_manifest_hash = $4
          WHERE document_id = $1`,
        [documentId, defaultTree.templateId, defaultTree.version, defaultTree.manifestHash],
      );
      await pool.query(
        `INSERT INTO document_tree_content (content_document_id, tree_document_id)
         SELECT content_document_id, document_id
           FROM document_nodes
          WHERE document_id = $1 AND content_document_id IS NOT NULL
         ON CONFLICT DO NOTHING`,
        [documentId],
      );

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const baseline = await ensureTreeSnapshot(client, {
          documentId,
          treeVersion: 1,
        });
        expect(baseline).toMatchObject({kind: 'tree-snapshot', version: 1, rootId});
        expect(baseline.nodes.map((node) => node.id)).toEqual([
          rootId,
          aId,
          bId,
        ]);

        let snapshots = await loadSnapshotRows(client, documentId);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatchObject({
          tree_version: '1',
          source: 'mutation',
          actor_id: null,
        });
        const baselineCreatedAt = snapshots[0]!.created_at;

        // A second ensure is a no-op: the first snapshot is authoritative.
        const ensured = await ensureTreeSnapshot(client, {
          documentId,
          treeVersion: 1,
        });
        expect(ensured).toEqual(baseline);
        snapshots = await loadSnapshotRows(client, documentId);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.created_at).toEqual(baselineCreatedAt);

        // The caller bumps the version, then freezes the new state.
        const version = await client.query<{tree_version: string}>(
          `UPDATE document_trees
              SET tree_version = tree_version + 1, updated_at = now()
            WHERE document_id = $1
          RETURNING tree_version`,
          [documentId],
        );
        expect(Number(version.rows[0]!.tree_version)).toBe(2);

        const event: TreeEvent = {
          type: 'tree.node.moved',
          treeVersion: 2,
          nodeId: aId,
          parentId: rootId,
          position: 1,
          at: '2026-12-08T00:00:00.000Z',
        };
        const snapshot = await buildCurrentTreeSnapshot(client, documentId);
        expect(snapshot).toEqual(baseline);

        const written = await writeTreeVersion(client, {
          documentId,
          treeVersion: 2,
          source: 'mutation',
          actor,
          event,
          snapshot,
        });
        expect(written.eventSeq).toBeGreaterThan(0);

        const events = await client.query<{
          event_seq: string | number;
          tree_version: string;
          payload: TreeEvent;
          actor_id: string;
          actor_name: string;
          created_at: Date;
        }>(
          `SELECT event_seq, tree_version, payload, actor_id, actor_name,
                  created_at
             FROM document_tree_events
            WHERE document_id = $1`,
          [documentId],
        );
        expect(events.rows).toHaveLength(1);
        expect(Number(events.rows[0]!.event_seq)).toBe(written.eventSeq);
        expect(events.rows[0]).toMatchObject({
          tree_version: '2',
          payload: event,
          actor_id: actor.id,
          actor_name: actor.name,
        });
        // The returned timestamp is the DB created_at, as an ISO string.
        expect(written.createdAt).toBe(
          events.rows[0]!.created_at.toISOString(),
        );

        snapshots = await loadSnapshotRows(client, documentId);
        expect(snapshots).toHaveLength(2);
        expect(snapshots[1]).toMatchObject({
          tree_version: '2',
          source: 'mutation',
          actor_id: actor.id,
        });
        // The stored JSON is the frozen structure: root and children intact.
        expect(snapshots[1]!.snapshot).toEqual(snapshot);
        expect(snapshots[1]!.snapshot.rootId).toBe(rootId);
        expect(snapshots[1]!.snapshot.nodes.map((node) => node.id)).toEqual([
          rootId,
          aId,
          bId,
        ]);
        const childA = snapshots[1]!.snapshot.nodes.find(
          (node) => node.id === aId,
        );
        expect(childA).toMatchObject({
          parentId: rootId,
          position: 0,
          label: 'A',
          contentDocumentId: contentA,
        });

        await client.query('COMMIT');

        // History is durable only after the caller's commit.
        const durable = await loadSnapshotRows(pool, documentId);
        expect(durable.map((row) => [row.tree_version, row.source])).toEqual([
          ['1', 'mutation'],
          ['2', 'mutation'],
        ]);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });
});
