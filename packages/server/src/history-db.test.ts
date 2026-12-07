// Real-database coverage for the shared history API: version_seq
// allocation under the document lock, state-hash dedupe on the partial
// unique index, explicit metadata, caller-supplied transaction clients,
// and version_seq ordering across skewed created_at values.
//
// The unit suite pins the SQL shapes with a mocked pool
// (flowdoc/persistence.test.ts); a mock cannot reveal partial-index
// inference gaps, sequence-claim races, or an ORDER BY that silently
// stops matching, so this file runs the real statements against a real
// Postgres.
//
// Gating: the suite only runs with TEST_DATABASE_URL set — CI's
// scripts/ci.mjs starts a disposable container and applies the migrations
// first. Without the variable every test below skips and the normal suite
// is unaffected.
//
// Local recipe:
//
//   export TEST_DATABASE_URL=postgres://lexical:lexical@localhost:5434/lexical
//   export DATABASE_URL="$TEST_DATABASE_URL"   # used by npm run db:migrate
//   npm run db:migrate
//   TEST_DATABASE_URL="$TEST_DATABASE_URL" \
//     npm test -w @lexical-collab/server -- src/history-db.test.ts
//
// Isolation: every test creates a uniquely named bucket and documents and
// removes them in `finally`. No test relies on pre-existing rows and
// shared tables are never truncated.

// Must stay the first import: it configures the environment before any
// module that transitively loads src/env.ts and the shared pool.
import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from './auth-types.js';
import {createBucket} from './buckets-db.js';
import {createDocumentRecord, pool} from './db.js';
import {hashState} from './document-state.js';
import {
  getLatestVersion,
  getLatestVersionState,
  insertVersionAt,
  listVersionStates,
  listVersions,
} from './history-db.js';

const actor: Actor = {id: 'history-db-actor', name: 'History DB Tester'};

/** Everything one test created, so `finally` can remove all of it again. */
type Fixture = {
  bucket: string;
  documentIds: string[];
};

async function makeFixture(): Promise<Fixture> {
  const suffix = randomUUID().replaceAll('-', '');
  const fixture: Fixture = {
    bucket: `history-db-${suffix}`,
    documentIds: [],
  };
  await createBucket(fixture.bucket, undefined, actor);
  return fixture;
}

async function cleanup(fixture: Fixture): Promise<void> {
  // Order matters: documents reference buckets.
  if (fixture.documentIds.length > 0) {
    await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
      fixture.documentIds,
    ]);
  }
  await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
}

type RawVersionRow = {
  id: string;
  version_seq: string;
  state_sha256: string | null;
  instance_id: string | null;
  created_at: Date;
};

async function rawVersionRows(
  documentId: string,
): Promise<RawVersionRow[]> {
  const result = await pool.query<RawVersionRow>(
    `SELECT id, version_seq, state_sha256, instance_id, created_at
       FROM document_versions
      WHERE document_id = $1
      ORDER BY version_seq ASC`,
    [documentId],
  );
  return result.rows;
}

async function historySeqOf(documentId: string): Promise<string> {
  const result = await pool.query<{history_seq: string}>(
    'SELECT history_seq FROM documents WHERE id = $1',
    [documentId],
  );
  return result.rows[0]!.history_seq;
}

describe.skipIf(!TEST_DATABASE_URL)('history version rows', () => {
  beforeAll(async () => {
    // One actionable failure instead of per-test pg errors when the
    // variable points at a database without the migrations applied.
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_versions'
          AND column_name IN ('version_seq', 'state_sha256', 'instance_id')`,
    );
    expect(
      columns.rows.map((row) => row.column_name).sort(),
      'TEST_DATABASE_URL is set but migration 0007 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['instance_id', 'state_sha256', 'version_seq']);
  });

  afterAll(async () => {
    // The pool is process-local (vitest isolates test files); close it so
    // a completed run never hangs on idle connections.
    await pool.end();
  });

  it('allocates version_seq from documents.history_seq and computes the state hash', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/history-seq-${randomUUID()}`,
        'History sequence test',
        Buffer.from('history-seq-base'),
      );
      fixture.documentIds.push(documentId);

      const state = Buffer.from('history-seq-state-1');
      const createdAt = new Date('2026-11-05T06:07:08.090Z');
      const versionId = await insertVersionAt(
        documentId,
        actor,
        [actor],
        'First edit',
        state,
        createdAt,
      );
      expect(versionId).toEqual(expect.any(Number));

      const rows = await rawVersionRows(documentId);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].version_seq)).toBe(1);
      expect(rows[0].state_sha256).toBe(hashState(state));
      expect(rows[0].instance_id).toBeNull();
      expect(new Date(rows[0].created_at).toISOString()).toBe(
        createdAt.toISOString(),
      );
      expect(await historySeqOf(documentId)).toBe('1');

      const versions = await listVersions(documentId);
      expect(versions).toHaveLength(1);
      expect(versions[0]!.id).toBe(versionId);
    } finally {
      await cleanup(fixture);
    }
  });

  it('skips a duplicate state hash without claiming another sequence number', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/history-dedupe-${randomUUID()}`,
        'History dedupe test',
        Buffer.from('history-dedupe-base'),
      );
      fixture.documentIds.push(documentId);

      const state = Buffer.from('history-dedupe-state');
      const first = await insertVersionAt(
        documentId,
        actor,
        [actor],
        'First',
        state,
        new Date('2026-11-05T06:07:08.090Z'),
      );
      expect(first).toEqual(expect.any(Number));

      // The same state under a different summary and timestamp: the
      // partial unique index on (document_id, state_sha256) makes the
      // repeat a no-op, and it never burns another sequence number.
      const duplicate = await insertVersionAt(
        documentId,
        actor,
        [actor],
        'Repeat',
        state,
        new Date('2026-11-06T06:07:08.090Z'),
      );
      expect(duplicate).toBeNull();

      const rows = await rawVersionRows(documentId);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].id)).toBe(first);
      expect(rows[0].state_sha256).toBe(hashState(state));
      expect(await historySeqOf(documentId)).toBe('1');
    } finally {
      await cleanup(fixture);
    }
  });

  it('stores explicit metadata verbatim without claiming a sequence number', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/history-explicit-${randomUUID()}`,
        'History explicit metadata test',
        Buffer.from('history-explicit-base'),
      );
      fixture.documentIds.push(documentId);

      const state = Buffer.from('history-explicit-state');
      const versionId = await insertVersionAt(
        documentId,
        actor,
        [actor],
        'Explicit metadata',
        state,
        new Date('2026-11-05T06:07:08.090Z'),
        {
          versionSeq: 42,
          stateSha256: 'history-db-explicit-sha',
          instanceId: 'instance-explicit',
        },
      );
      expect(versionId).toEqual(expect.any(Number));

      const rows = await rawVersionRows(documentId);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].version_seq)).toBe(42);
      expect(rows[0].state_sha256).toBe('history-db-explicit-sha');
      expect(rows[0].instance_id).toBe('instance-explicit');
      // An explicit sequence number is used, never claimed.
      expect(await historySeqOf(documentId)).toBe('0');
    } finally {
      await cleanup(fixture);
    }
  });

  it('inserts on the caller’s transaction client without committing it', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/history-client-${randomUUID()}`,
        'History client transaction test',
        Buffer.from('history-client-base'),
      );
      fixture.documentIds.push(documentId);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const versionId = await insertVersionAt(
          documentId,
          actor,
          [actor],
          'On the caller’s client',
          Buffer.from('history-client-state'),
          new Date('2026-11-05T06:07:08.090Z'),
          undefined,
          client,
        );
        expect(versionId).toEqual(expect.any(Number));
        // The row is invisible to every other connection until the caller
        // commits — the insert neither opened nor closed a transaction.
        const uncommitted = await pool.query(
          'SELECT id FROM document_versions WHERE document_id = $1',
          [documentId],
        );
        expect(uncommitted.rows).toEqual([]);
        await client.query('COMMIT');
      } finally {
        client.release();
      }

      const committed = await pool.query(
        'SELECT id FROM document_versions WHERE document_id = $1',
        [documentId],
      );
      expect(committed.rows).toHaveLength(1);
      expect(await historySeqOf(documentId)).toBe('1');
    } finally {
      await cleanup(fixture);
    }
  });

  it('orders by version_seq even when created_at is skewed', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/history-order-${randomUUID()}`,
        'History ordering test',
        Buffer.from('history-order-base'),
      );
      fixture.documentIds.push(documentId);

      // The newer timestamp is inserted first, so allocation order and
      // wall-clock order disagree: version 1 is the late row.
      const lateAt = new Date('2026-12-01T00:00:00.000Z');
      const earlyAt = new Date('2026-11-01T00:00:00.000Z');
      const lateState = Buffer.from('history-order-late');
      const earlyState = Buffer.from('history-order-early');
      const lateId = await insertVersionAt(
        documentId,
        actor,
        [actor],
        'Late creation',
        lateState,
        lateAt,
      );
      const earlyId = await insertVersionAt(
        documentId,
        actor,
        [actor],
        'Early creation',
        earlyState,
        earlyAt,
      );
      expect(lateId).toEqual(expect.any(Number));
      expect(earlyId).toEqual(expect.any(Number));

      // listVersions is newest-first by version_seq, and created_at
      // stays a display value.
      const versions = await listVersions(documentId);
      expect(versions.map((version) => version.summary)).toEqual([
        'Early creation',
        'Late creation',
      ]);
      expect(versions[0]!.createdAt).toBe(earlyAt.toISOString());
      expect(versions[1]!.createdAt).toBe(lateAt.toISOString());

      // The latest version is the newest sequence number, not the newest
      // wall-clock timestamp.
      const latest = await getLatestVersion(documentId);
      expect(latest!.id).toBe(earlyId);
      expect(latest!.state).toEqual(earlyState);

      const latestState = await getLatestVersionState(documentId);
      expect(latestState).toEqual(earlyState);

      // listVersionStates returns the newest-N rows oldest-first, again
      // by version_seq.
      const two = await listVersionStates(documentId, 2);
      expect(two.map((version) => version.summary)).toEqual([
        'Late creation',
        'Early creation',
      ]);
    } finally {
      await cleanup(fixture);
    }
  });
});
