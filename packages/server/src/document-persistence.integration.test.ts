// Real-database coverage for the transactional document revision store: the
// per-document Postgres advisory lock serializes two concurrent divergent
// stores into one merged revision, the state vector/revision columns
// advance, and the history append writes exactly one deduped version row.
//
// The unit suite pins the resolution logic against fakes; a mock cannot
// reveal advisory-lock serialization, schema drift, or a dedupe predicate
// that silently stops matching, so this file runs the real statements
// against a real Postgres.
//
// Gating: the suite only runs with TEST_DATABASE_URL set — CI's
// scripts/ci.mjs starts a disposable container and applies the migrations
// first. Without the variable every test below skips and the normal suite
// is unaffected. The tests never require Docker themselves.
//
// Local recipe:
//
//   docker compose -p lexical-pg-tests --profile e2e up -d --wait db-e2e
//   export TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical
//   export DATABASE_URL="$TEST_DATABASE_URL"   # used by npm run db:migrate
//   npm run db:migrate
//   npm test -w @lexical-collab/server -- src/document-persistence.integration.test.ts
//   docker compose -p lexical-pg-tests --profile e2e down -v --remove-orphans
//
// Isolation: every test creates a uniquely named bucket and documents and
// removes them in `finally`. No test relies on pre-existing rows and
// shared tables are never truncated.

// Must stay the first import: it configures the environment before any
// module that transitively loads src/env.ts and the shared pool.
import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import * as Y from 'yjs';

import type {Actor} from './auth-types.js';
import {createBucket} from './buckets-db.js';
import {
  createDocumentRecord,
  deleteDocumentRecord,
  getDocumentState,
  pool,
} from './db.js';
import {hashState} from './document-state.js';
import {storeDocumentRevision} from './document-persistence.js';
import {getVersion} from './history-db.js';
import {
  drainContentInvalidationsForTree,
} from './tree/review-db.js';
import {createTree} from './tree/tree-db.js';

function docWith(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** Extends a lineage: same client history, strictly higher clock. */
function nextStateOf(state: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  doc.getText('t').insert(doc.getText('t').length, text);
  return Y.encodeStateAsUpdate(doc);
}

/**
 * Diverges from a shared base on a fresh client id. Two states built this
 * way from the same base are concurrent: each is ahead on its own client.
 */
function divergentFrom(base: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, base);
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function textOf(state: Uint8Array): string {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  doc.destroy();
  return doc.getText('t').toString();
}

const actor: Actor = {id: 'dpg-revision-actor', name: 'Revision Tester'};

/** Everything one test created, so `finally` can remove all of it again. */
type Fixture = {
  bucket: string;
  documentIds: string[];
};

async function makeFixture(): Promise<Fixture> {
  const suffix = randomUUID().replaceAll('-', '');
  const fixture: Fixture = {
    bucket: `dpg-revisions-${suffix}`,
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

/** The documents row's multi-instance columns for one document. */
async function revisionRow(
  documentId: string,
): Promise<{
  state_revision: string;
  history_seq: string;
  state_vector: Buffer | null;
}> {
  const result = await pool.query<{
    state_revision: string;
    history_seq: string;
    state_vector: Buffer | null;
  }>(
    'SELECT state_revision, history_seq, state_vector FROM documents WHERE id = $1',
    [documentId],
  );
  return result.rows[0];
}

describe.skipIf(!TEST_DATABASE_URL)('document revision persistence', () => {
  beforeAll(async () => {
    // One actionable failure instead of per-test pg errors when the
    // variable points at a database without the migrations applied.
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'documents'
          AND column_name IN ('state_vector', 'state_revision', 'history_seq')`,
    );
    expect(
      columns.rows.map((row) => row.column_name).sort(),
      'TEST_DATABASE_URL is set but migration 0007 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['history_seq', 'state_revision', 'state_vector']);
  });

  afterAll(async () => {
    // The pool is process-local (vitest isolates test files); close it so
    // a completed run never hangs on idle connections.
    await pool.end();
  });

  it('stores content for an unpinned legacy tree without review digest work', async () => {
    const fixture = await makeFixture();
    const treeId = randomUUID();
    const contentId = randomUUID();
    const nodeId = randomUUID();
    try {
      const base = docWith('legacy base');
      await createDocumentRecord(
        treeId,
        fixture.bucket,
        `docs/legacy-tree-${randomUUID()}`,
        'Legacy tree',
        docWith('tree'),
      );
      await createDocumentRecord(
        contentId,
        fixture.bucket,
        `docs/legacy-content-${randomUUID()}`,
        'Legacy content',
        base,
      );
      fixture.documentIds.push(treeId, contentId);
      await createTree({
        documentId: treeId,
        root: {
          id: nodeId,
          label: 'Root',
          contentDocumentId: contentId,
          acl: {owner: ['read', 'edit', 'manage_tree']},
        },
      });
      await pool.query(
        `INSERT INTO document_tree_content (content_document_id, tree_document_id)
         VALUES ($1, $2)`,
        [contentId, treeId],
      );

      const stored = await storeDocumentRevision({
        documentId: contentId,
        state: nextStateOf(base, ' edited'),
        instanceId: 'legacy-instance',
        history: {actor, actors: [actor], summary: 'Legacy edit'},
      });
      expect(stored.changed).toBe(true);
      expect(stored.historyVersionId).not.toBeNull();
      const pending = await pool.query<{count: string}>(
        `SELECT count(*)::text AS count FROM tree_content_invalidations
          WHERE tree_document_id = $1 AND processed_at IS NULL`,
        [treeId],
      );
      expect(pending.rows[0]?.count).toBe('0');

      // A row committed while the tree was still pinned must be consumable
      // after it becomes unpinned, without loading a template.
      await pool.query(
        `INSERT INTO tree_content_invalidations
           (id, content_document_id, tree_document_id, node_id, actor_id,
            actor_name, section_digest)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          randomUUID(),
          contentId,
          treeId,
          nodeId,
          actor.id,
          actor.name,
          'sha256:legacy-pending',
        ],
      );
      await expect(
        drainContentInvalidationsForTree(treeId),
      ).resolves.toBeUndefined();
      const drained = await pool.query<{processed_at: string | null}>(
        `SELECT processed_at FROM tree_content_invalidations
          WHERE tree_document_id = $1`,
        [treeId],
      );
      expect(drained.rows).toHaveLength(1);
      expect(drained.rows[0]?.processed_at).not.toBeNull();
    } finally {
      await pool.query(
        'DELETE FROM tree_content_invalidations WHERE tree_document_id = $1',
        [treeId],
      );
      await pool.query(
        'DELETE FROM document_tree_content WHERE tree_document_id = $1',
        [treeId],
      );
      await pool.query('DELETE FROM document_trees WHERE document_id = $1', [
        treeId,
      ]);
      await cleanup(fixture);
    }
  });

  it('merges two concurrent divergent stores into one revision with a single history row', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      const base = docWith('base');
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/merge-${randomUUID()}`,
        'Concurrent merge test',
        base,
      );
      fixture.documentIds.push(documentId);

      const fromA = divergentFrom(base, 'from-a');
      const fromB = divergentFrom(base, 'from-b');

      // Two instances store divergent snapshots of the same document at
      // the same time, each on its own pooled client. The per-document
      // advisory lock serializes them: the first wins its write, the
      // second must merge instead of regressing the first instance's text.
      const [storedA, storedB] = await Promise.all([
        storeDocumentRevision({
          documentId,
          state: fromA,
          instanceId: 'instance-a',
        }),
        storeDocumentRevision({
          documentId,
          state: fromB,
          instanceId: 'instance-b',
        }),
      ]);
      expect(storedA.changed).toBe(true);
      expect(storedB.changed).toBe(true);

      const merged = await getDocumentState(documentId);
      expect(merged).not.toBeNull();
      const mergedText = textOf(new Uint8Array(merged!));
      expect(mergedText).toContain('base');
      expect(mergedText).toContain('from-a');
      expect(mergedText).toContain('from-b');

      // Two winning stores: one incoming-dominates write plus one merge.
      // Neither requested history yet, so no sequence number was claimed.
      expect(await revisionRow(documentId)).toMatchObject({
        state_revision: '2',
        history_seq: '0',
      });

      // The debounced history flush, as production runs it after Task 6:
      // it re-stores the current post-merge state under the lock and asks
      // for one version. The state is equal, so no third revision is
      // written — the appended row is the only effect.
      const flushed = await storeDocumentRevision({
        documentId,
        state: new Uint8Array(merged!),
        instanceId: 'instance-a',
        history: {actor, actors: [actor], summary: 'Merged revision'},
      });
      expect(flushed.changed).toBe(false);
      expect(flushed.historyVersionId).not.toBeNull();

      const versions = await pool.query<{
        id: string;
        version_seq: string | null;
        state_sha256: string | null;
        instance_id: string | null;
      }>(
        `SELECT id, version_seq, state_sha256, instance_id
           FROM document_versions WHERE document_id = $1`,
        [documentId],
      );
      expect(versions.rows).toHaveLength(1);
      expect(versions.rows[0]?.version_seq).not.toBeNull();
      expect(Number(versions.rows[0]?.version_seq)).toBe(1);
      expect(versions.rows[0]?.state_sha256).toBe(
        hashState(new Uint8Array(merged!)),
      );
      expect(versions.rows[0]?.instance_id).toBe('instance-a');

      // The version row decrypts back to the merged state.
      const version = await getVersion(
        documentId,
        Number(flushed.historyVersionId!),
      );
      expect(version).not.toBeNull();
      expect(textOf(new Uint8Array(version!.state))).toBe(mergedText);

      // The equal flush did not bump the revision; the append claimed
      // exactly one history sequence number.
      expect(await revisionRow(documentId)).toMatchObject({
        state_revision: '2',
        history_seq: '1',
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it('appends at most one history row per distinct state hash', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      const base = docWith('base');
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/dedupe-${randomUUID()}`,
        'History dedupe test',
        base,
      );
      fixture.documentIds.push(documentId);

      const next = nextStateOf(base, 'next');
      const history = {actor, actors: [actor], summary: 'First revision'};

      const first = await storeDocumentRevision({
        documentId,
        state: next,
        instanceId: 'instance-a',
        history,
      });
      expect(first.changed).toBe(true);
      expect(first.historyVersionId).not.toBeNull();

      // A duplicate flush of the same state: unchanged and deduped — the
      // partial unique index makes the repeat append a no-op instead of a
      // second version row, and it never claims another sequence number.
      const repeat = await storeDocumentRevision({
        documentId,
        state: next,
        instanceId: 'instance-b',
        history,
      });
      expect(repeat.changed).toBe(false);
      expect(repeat.historyVersionId).toBeNull();

      const versions = await pool.query<{id: string; version_seq: string}>(
        'SELECT id, version_seq FROM document_versions WHERE document_id = $1',
        [documentId],
      );
      expect(versions.rows).toHaveLength(1);
      expect(versions.rows[0]?.id).toBe(String(first.historyVersionId));
      expect(Number(versions.rows[0]?.version_seq)).toBe(1);

      expect(await revisionRow(documentId)).toMatchObject({
        state_revision: '1',
        history_seq: '1',
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it('adopts the incoming state when the stored state is missing', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      const base = docWith('base');
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/fresh-${randomUUID()}`,
        'Fresh state test',
        base,
      );
      fixture.documentIds.push(documentId);
      // Wipe the stored snapshot: a row whose state reads as absent must
      // adopt the incoming state instead of comparing against nothing.
      await pool.query(
        `UPDATE documents
            SET state = NULL, encryption = NULL,
                state_nonce = NULL, state_tag = NULL
          WHERE id = $1`,
        [documentId],
      );

      const fresh = docWith('fresh-start');
      const result = await storeDocumentRevision({
        documentId,
        state: fresh,
        instanceId: 'instance-a',
      });
      expect(result.changed).toBe(true);
      expect(result.state).toEqual(fresh);

      const stored = await getDocumentState(documentId);
      expect(stored).not.toBeNull();
      expect(textOf(new Uint8Array(stored!))).toBe('fresh-start');

      const row = await revisionRow(documentId);
      expect(row.state_revision).toBe('1');
      // The write also refreshes the state vector for cheap comparisons.
      const vector = new Y.Doc();
      Y.applyUpdate(vector, fresh);
      expect(row.state_vector).not.toBeNull();
      expect(new Uint8Array(row.state_vector!)).toEqual(
        Y.encodeStateVector(vector),
      );
      vector.destroy();
    } finally {
      await cleanup(fixture);
    }
  });

  it('records the current persisted state when the history flush arrives stale (interleaving regression)', async () => {
    // Review I2's exact window, replayed on a real database: the history
    // recorder used to persist in one transaction and append in a second.
    // Another instance's snapshot could commit between them; the second
    // store then resolved `stored-dominates` and silently dropped the
    // history request without appending anything. The store is now ONE
    // lock-held operation, and a flush that arrives stale records the
    // CURRENT stored state instead of discarding the version.
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      const base = docWith('base');
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/stale-flush-${randomUUID()}`,
        'Stale flush regression',
        base,
      );
      fixture.documentIds.push(documentId);

      // Another instance's snapshot commits first (no history request —
      // a debounced store), advancing the row past this flush's snapshot.
      const newer = nextStateOf(base, 'from-the-other-instance');
      const theirs = await storeDocumentRevision({
        documentId,
        state: newer,
        instanceId: 'instance-b',
      });
      expect(theirs.changed).toBe(true);

      // The history flush lands with its now-stale snapshot. It must not
      // rewrite the row — and must not drop the version either.
      const stale = await storeDocumentRevision({
        documentId,
        state: base,
        instanceId: 'instance-a',
        history: {actor, actors: [actor], summary: 'Coalesced local edits'},
      });
      expect(stale.changed).toBe(false);
      expect(stale.historyVersionId).not.toBeNull();
      // The flush resolved to the current stored state, not its own stale
      // snapshot.
      expect(textOf(stale.state)).toBe('basefrom-the-other-instance');

      const stored = await getDocumentState(documentId);
      expect(textOf(new Uint8Array(stored!))).toBe(
        'basefrom-the-other-instance',
      );

      const versions = await pool.query<{
        id: string;
        version_seq: string;
        state_sha256: string;
      }>(
        `SELECT id, version_seq, state_sha256
           FROM document_versions WHERE document_id = $1`,
        [documentId],
      );
      expect(versions.rows).toHaveLength(1);
      // The appended row is the other instance's committed state — the
      // state the document actually holds, exactly once.
      expect(versions.rows[0]?.state_sha256).toBe(
        hashState(new Uint8Array(stored!)),
      );

      // Exactly one snapshot write happened (the other instance's); the
      // stale flush did not rewrite or resurrect anything.
      expect(await revisionRow(documentId)).toMatchObject({
        state_revision: '1',
        history_seq: '1',
      });
    } finally {
      await cleanup(fixture);
    }
  });

  it('never resurrects a deleted document from a late store', async () => {
    const fixture = await makeFixture();
    const documentId = randomUUID();
    try {
      const base = docWith('base');
      await createDocumentRecord(
        documentId,
        fixture.bucket,
        `docs/deleted-${randomUUID()}`,
        'Deleted document test',
        base,
      );
      await deleteDocumentRecord(documentId);

      // A debounced store that lands after the API delete: the state write
      // matches no row and the history claim matches no row, so nothing
      // persists. The result reports the revision it resolved (changed),
      // but the database is the truth the callers trust.
      const result = await storeDocumentRevision({
        documentId,
        state: docWith('late-write'),
        instanceId: 'instance-a',
        history: {actor, actors: [actor], summary: 'Late store'},
      });
      expect(result.historyVersionId).toBeNull();

      const rows = await pool.query('SELECT 1 FROM documents WHERE id = $1', [
        documentId,
      ]);
      expect(rows.rows).toEqual([]);
      const versions = await pool.query(
        'SELECT 1 FROM document_versions WHERE document_id = $1',
        [documentId],
      );
      expect(versions.rows).toEqual([]);
    } finally {
      await cleanup(fixture);
    }
  });
});
