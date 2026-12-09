// Real-Postgres coverage for the tree event replay store.
//
// The hub filters and pages events; these loaders must return the durable
// rows in global event_seq order for the requested documents only.
//
// Gating: the suite only runs with TEST_DATABASE_URL set.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {
  loadTreeEventFloor,
  loadTreeEventHead,
  loadTreeEvents,
  loadTreeRoomEventHead,
} from './tree-db.js';
import {createTree} from './tree-db.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import type {TreeEvent} from './types.js';

const AT = '2026-12-08T00:00:00.000Z';

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-events/${id}`, title],
  );
}

async function insertEvent(
  documentId: string,
  treeVersion: number,
  nodeId: string,
  position: number,
  override?: TreeEvent,
): Promise<number> {
  const event: TreeEvent = override ?? {
    type: 'tree.node.moved',
    treeVersion,
    nodeId,
    parentId: 'root',
    position,
    at: AT,
  };
  const inserted = await pool.query<{event_seq: string | number}>(
    `INSERT INTO document_tree_events
       (id, document_id, tree_version, type, node_id, parent_id, position,
        payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING event_seq`,
    [
      randomUUID(),
      documentId,
      treeVersion,
      event.type,
      nodeId,
      event.parentId,
      position,
      JSON.stringify(event),
    ],
  );
  return Number(inserted.rows[0]!.event_seq);
}

describe.skipIf(!TEST_DATABASE_URL)('tree event store', () => {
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

  it('keeps review-only rows out of the editing-room cursor', async () => {
    const documentId = randomUUID();
    const contentId = randomUUID();
    try {
      await insertDocument(documentId, 'Review stream cursor');
      await insertDocument(contentId, 'Review stream content');
      await createTree({
        documentId,
        root: {
          id: randomUUID(),
          label: 'Root',
          contentDocumentId: contentId,
          acl: {owner: ['read', 'edit', 'manage_tree']},
        },
      });
      const structural = await insertEvent(documentId, 2, 'node-1', 0);
      const review = await insertEvent(documentId, 2, 'node-1', 0);
      await pool.query(
        `UPDATE document_tree_events SET review_only = true WHERE event_seq = $1`,
        [review],
      );
      // Label-only title edits stay in the history stream but must not advance
      // the cursor that fences editing rooms.
      const labelOnly = await insertEvent(documentId, 3, 'node-1', 0, {
        type: 'tree.node.renamed',
        treeVersion: 3,
        nodeId: 'node-1',
        parentId: 'root',
        position: 0,
        label: 'Renamed',
        previousLabel: 'Root',
        labelOnly: true,
        at: AT,
      });
      const labelOnlyRow = await pool.query<{review_only: boolean}>(
        `SELECT review_only FROM document_tree_events WHERE event_seq = $1`,
        [labelOnly],
      );
      expect(labelOnlyRow.rows[0]?.review_only).toBe(false);

      expect(await loadTreeEventHead([documentId])).toBe(labelOnly);
      expect(await loadTreeRoomEventHead([documentId])).toBe(structural);
      expect(await loadTreeRoomEventHead([])).toBe(0);
    } finally {
      await deleteTreeFixtures([documentId, contentId]);
    }
  });

  it('pages events for the requested documents in global sequence order', async () => {
    const docA = randomUUID();
    const docB = randomUUID();
    const contentA = randomUUID();
    const contentB = randomUUID();
    const documentIds = [docA, docB, contentA, contentB];

    try {
      await insertDocument(docA, 'Tree A');
      await insertDocument(docB, 'Tree B');
      await insertDocument(contentA, 'Tree A content');
      await insertDocument(contentB, 'Tree B content');
      await createTree({
        documentId: docA,
        root: {
          id: randomUUID(),
          label: 'A',
          contentDocumentId: contentA,
          acl: {owner: ['read', 'edit', 'manage_tree']},
        },
      });
      await createTree({
        documentId: docB,
        root: {
          id: randomUUID(),
          label: 'B',
          contentDocumentId: contentB,
          acl: {owner: ['read', 'edit', 'manage_tree']},
        },
      });

      const a1 = await insertEvent(docA, 2, 'a-1', 1);
      const b1 = await insertEvent(docB, 2, 'b-1', 1);
      const a2 = await insertEvent(docA, 3, 'a-2', 0);
      const b2 = await insertEvent(docB, 3, 'b-2', 0);
      const a3 = await insertEvent(docA, 4, 'a-3', 2);

      expect(a1).toBeLessThan(b1);
      expect(b1).toBeLessThan(a2);
      expect(a2).toBeLessThan(b2);
      expect(b2).toBeLessThan(a3);

      const allA = await loadTreeEvents({
        documentIds: [docA],
        afterEventSeq: 0,
        limit: 10,
      });
      expect(allA.map((row) => row.eventSeq)).toEqual([a1, a2, a3]);
      expect(allA.map((row) => row.documentId)).toEqual([docA, docA, docA]);
      expect(allA.map((row) => row.event.nodeId)).toEqual([
        'a-1',
        'a-2',
        'a-3',
      ]);
      expect(allA[0]!.event).toEqual({
        type: 'tree.node.moved',
        treeVersion: 2,
        nodeId: 'a-1',
        parentId: 'root',
        position: 1,
        at: AT,
      });

      const after = await loadTreeEvents({
        documentIds: [docA],
        afterEventSeq: a1,
        limit: 10,
      });
      expect(after.map((row) => row.eventSeq)).toEqual([a2, a3]);

      const page = await loadTreeEvents({
        documentIds: [docA],
        afterEventSeq: 0,
        limit: 2,
      });
      expect(page.map((row) => row.eventSeq)).toEqual([a1, a2]);

      const both = await loadTreeEvents({
        documentIds: [docA, docB],
        afterEventSeq: 0,
        limit: 10,
      });
      expect(both.map((row) => row.eventSeq)).toEqual([a1, b1, a2, b2, a3]);

      expect(await loadTreeEventHead([docA])).toBe(a3);
      expect(await loadTreeEventHead([docB])).toBe(b2);
      expect(await loadTreeEventHead([docA, docB])).toBe(a3);
      expect(await loadTreeEventHead([])).toBe(0);
      expect(await loadTreeEventHead([randomUUID()])).toBe(0);

      expect(await loadTreeEventFloor([docA])).toBe(a1);
      expect(await loadTreeEventFloor([docB])).toBe(b1);
      expect(await loadTreeEventFloor([docA, docB])).toBe(a1);
      expect(await loadTreeEventFloor([])).toBe(0);
    } finally {
      await deleteTreeFixtures(documentIds);
    }
  });
});
