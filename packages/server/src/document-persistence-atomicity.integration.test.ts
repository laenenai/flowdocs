// Real-Postgres proof that the content revision and its invalidation outbox
// write are one atomic transaction: an injected outbox failure must roll back
// the bytes and the history row together.
//
// Gating: like the other real-database suites, this only runs with
// TEST_DATABASE_URL set. The review-db hook is mocked so the failure is
// injected exactly at the outbox write boundary.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import type {Actor} from './auth-types.js';
import {createBucket} from './buckets-db.js';
import {
  createDocumentRecord,
  deleteDocumentRecord,
  getDocumentState,
  pool,
} from './db.js';
import {storeDocumentRevision} from './document-persistence.js';

const outbox = vi.hoisted(() => ({calls: 0}));

vi.mock('./tree/review-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./tree/review-db.js')>();
  return {
    ...actual,
    enqueueContentInvalidation: async () => {
      outbox.calls += 1;
      throw new Error('injected outbox write failure');
    },
  };
});

const actor: Actor = {id: 'outbox-atomicity-actor', name: 'Atomicity Tester'};

function docWith(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function nextStateOf(state: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  doc.getText('t').insert(doc.getText('t').length, text);
  return Y.encodeStateAsUpdate(doc);
}

function textOf(state: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const text = doc.getText('t').toString();
  doc.destroy();
  return text;
}

describe.skipIf(!TEST_DATABASE_URL)('content and invalidation atomicity', () => {
  const bucket = `dpg-atomicity-${randomUUID().replaceAll('-', '')}`;
  const documentId = randomUUID();

  beforeAll(async () => {
    await createBucket(bucket, undefined, actor);
  });

  afterAll(async () => {
    await deleteDocumentRecord(documentId).catch(() => undefined);
    await pool.query('DELETE FROM buckets WHERE name = $1', [bucket]);
    await pool.end();
  });

  it('rolls back content and history when the outbox write fails', async () => {
    const base = docWith('base');
    await createDocumentRecord(
      documentId,
      bucket,
      `docs/atomicity-${randomUUID()}`,
      'Outbox atomicity',
      base,
    );
    const before = await getDocumentState(documentId);
    expect(before).not.toBeNull();
    expect(textOf(new Uint8Array(before!))).toBe('base');

    await expect(
      storeDocumentRevision({
        documentId,
        state: nextStateOf(base, ' edited'),
        instanceId: 'atomicity-instance',
        history: {actor, actors: [actor], summary: 'Attempted edit'},
      }),
    ).rejects.toThrow('injected outbox write failure');
    expect(outbox.calls).toBe(1);

    // The bytes and the history append are in the same transaction as the
    // outbox row, so both must still be the pre-edit values.
    const after = await getDocumentState(documentId);
    expect(after).not.toBeNull();
    expect(textOf(new Uint8Array(after!))).toBe('base');
    const versions = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM document_versions
        WHERE document_id = $1`,
      [documentId],
    );
    expect(versions.rows[0]?.count).toBe('0');
    const pending = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_content_invalidations
        WHERE content_document_id = $1`,
      [documentId],
    );
    expect(pending.rows[0]?.count).toBe('0');
  });
});
