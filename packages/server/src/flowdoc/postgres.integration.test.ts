// Real-database coverage for the FlowDoc Postgres contract: migration
// 0004's tables and indexes, the hidden `__flowdoc_staging__/` read-surface
// filter, the transfer audit, the staging lifecycle (including the
// generation fences), and the import persistence helpers.
//
// The rest of the FlowDoc suite pins SQL shapes against a mocked pool. A
// mock cannot reveal schema drift, a planner-visible predicate mistake, or
// a timestamp-precision fence that silently stops matching; this file runs
// the real statements against a real Postgres.
//
// Gating: the suite only runs with TEST_DATABASE_URL set — CI's
// scripts/ci.mjs starts a disposable container and applies the migrations
// first. Without the variable every test below skips and the normal suite
// is unaffected. The tests never require Docker themselves.
//
// Local recipe (see docs/runbooks/flowdoc-import-export.md for details):
//
//   docker compose -p lexical-pg-tests --profile e2e up -d --wait db-e2e
//   export TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical
//   export DATABASE_URL="$TEST_DATABASE_URL"   # used by npm run db:migrate
//   npm run db:migrate
//   npm test -w @lexical-collab/server -- src/flowdoc/postgres.integration.test.ts
//   docker compose -p lexical-pg-tests --profile e2e down -v --remove-orphans
//
// Isolation: every test creates uniquely named buckets, documents, actors,
// import rows, and audit rows, and removes them in `finally`. No test relies
// on pre-existing rows and shared tables are never truncated. The suite
// forces DATABASE_URL to TEST_DATABASE_URL, so a development .env can never
// point it at the wrong database.

// Must stay the first import: it configures the environment before any
// module that transitively loads src/env.ts and the shared pool. The gating
// value below is the helper's normalized (trimmed) export, never the raw
// environment variable.
import {TEST_DATABASE_URL} from './postgres-integration-env.js';

import {createHash,randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {
  createBucket,
  deleteBucket,
  listBucketDocuments,
  lookupDocument,
} from '../buckets-db.js';
import {
  insertImportedCommentThreads,
  listCommentThreads,
} from '../comments-db.js';
import {
  createDocumentRecord,
  deleteDocumentRecord,
  documentExists,
  getDocument,
  getDocumentLocation,
  getDocumentState,
  listDocuments,
  pool,
} from '../db.js';
import {retentionPool} from '../db-pool.js';
import {insertVersionAt, listVersionStates} from '../history-db.js';
import {
  approveErasure,
  loadErasureRequestHash,
  requestErasure,
} from '../tree/privacy.js';
import {deleteTreeFixtures} from '../tree/test-fixtures.js';
import {
  recordFlowdocTransfer,
  type FlowdocTransferAuditInput,
} from './audit-db.js';
import {buildFlowdoc} from './build.js';
import {BUILD_ASSET_ID,makeBuildDocument,makeBuildInput} from './build.test-helpers.js';
import {makeThread} from './comments.test-helpers.js';
import {privacyHmac} from '../tree/activity-store.js';
import {
  importFlowdoc,
  sweepStaleImports,
  type ImportFlowdocOptions,
} from './import-service.js';
import {readFlowdocLimits} from './limits.js';
import {
  FLOWDOC_STAGING_KEY_PREFIX,
  type FlowdocCommentThread,
} from './types.js';

const LIMITS = readFlowdocLimits(process.env);

/** Everything one test created, so `finally` can remove all of it again. */
type Fixture = {
  actor: Actor;
  bucket: string;
  documentIds: string[];
  importIds: string[];
  /** Every actor id used in flowdoc_imports / flowdoc_transfers rows. */
  actorIds: string[];
};

function uniqueId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll('-', '')}`;
}

async function makeFixture(): Promise<Fixture> {
  const suffix = randomUUID().replaceAll('-', '');
  const fixture: Fixture = {
    actor: {id: `fdpg-actor-${suffix}`, name: 'FlowDoc PG test'},
    bucket: `fdpg-${suffix}`,
    documentIds: [],
    importIds: [],
    actorIds: [],
  };
  fixture.actorIds.push(fixture.actor.id);
  await createBucket(fixture.bucket, undefined, fixture.actor);
  return fixture;
}

async function cleanup(fixture: Fixture): Promise<void> {
  // Order matters: documents reference buckets; the flowdoc tables have no
  // foreign keys, so their rows are removed by id/actor explicitly.
  // Delete by id and by the fixture's unique bucket: a regression may leave
  // an unexpected document behind, and cleanup must still reveal the original
  // assertion instead of failing on the bucket foreign key.
  await pool.query(
    'DELETE FROM documents WHERE id = ANY($1::text[]) OR bucket = $2',
    [fixture.documentIds, fixture.bucket],
  );
  await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
  if (fixture.importIds.length > 0) {
    await pool.query('DELETE FROM flowdoc_imports WHERE id = ANY($1::text[])', [
      fixture.importIds,
    ]);
  }
  if (fixture.actorIds.length > 0) {
    await pool.query(
      'DELETE FROM flowdoc_imports WHERE actor_id = ANY($1::text[])',
      [fixture.actorIds],
    );
    await pool.query(
      'DELETE FROM flowdoc_transfers WHERE actor_id = ANY($1::text[])',
      [fixture.actorIds],
    );
  }
}

/** Insert a `flowdoc_imports` row directly, as the migrations allow. */
async function insertImportRow(
  fixture: Fixture,
  overrides: {
    actorId?: string;
    idempotencyKey?: string | null;
    documentId?: string | null;
    status?: 'staging' | 'ready' | 'failed';
    errorCode?: string | null;
  } = {},
): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO flowdoc_imports
       (id, actor_id, idempotency_key, bucket, key, document_id, title,
        profile, include_history, archive_sha256, status, error_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'archive', true, $8, $9, $10)`,
    [
      id,
      overrides.actorId ?? fixture.actor.id,
      overrides.idempotencyKey ?? null,
      fixture.bucket,
      `imports/${id}`,
      overrides.documentId ?? null,
      'FlowDoc PG test import',
      'ab'.repeat(32),
      overrides.status ?? 'staging',
      overrides.errorCode ?? null,
    ],
  );
  fixture.importIds.push(id);
  return id;
}

/** Distinct plaintext bytes for a document or version state. */
function stateFor(id: string): Buffer {
  return Buffer.from(`flowdoc-pg-state:${id}`);
}

/**
 * Row-level existence in `documents`, deliberately ignoring the staging
 * read filter: a hidden staging document reads as absent from every
 * production surface (`documentExists` returns false for it), so only this
 * raw check can prove a staging row survived or was deleted.
 */
async function documentRowExists(id: string): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM documents WHERE id = $1', [
    id,
  ]);
  return (result.rowCount ?? 0) === 1;
}

/** The exact staging-prefix comparison the read surfaces use (inverted). */
function stagingKeyPredicate(column: string): string {
  return `left(${column}, ${FLOWDOC_STAGING_KEY_PREFIX.length}) = $2`;
}

// Always-run guard for the gate itself: the integration suite must run
// exactly when the env helper exported a non-empty value. Gating on the raw
// environment variable would treat a whitespace-only value (for example
// TEST_DATABASE_URL="   ") as present, run the suite, and — because the
// helper correctly treats it as absent — leave DATABASE_URL pointing at
// whatever .env provides: an unrelated database.
describe('TEST_DATABASE_URL gating', () => {
  it('gates on the trimmed value the env helper exports', () => {
    expect(TEST_DATABASE_URL).toBe(
      (process.env.TEST_DATABASE_URL ?? '').trim(),
    );
    // No surrounding whitespace survives normalization, so a whitespace-only
    // raw value yields '' and the gated suite below skips.
    expect(TEST_DATABASE_URL.trim()).toBe(TEST_DATABASE_URL);
  });
});

describe.skipIf(!TEST_DATABASE_URL)(
  'FlowDoc Postgres integration',
  () => {
    beforeAll(async () => {
      // One actionable failure instead of per-test pg errors when the
      // variable points at a database without the migrations applied.
      const tables = await pool.query<{table_name: string}>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = current_schema()
            AND table_name IN ('flowdoc_transfers', 'flowdoc_imports')`,
      );
      expect(
        tables.rows.map((row) => row.table_name).sort(),
        'TEST_DATABASE_URL is set but migration 0004 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
      ).toEqual(['flowdoc_imports', 'flowdoc_transfers']);
    });

    afterAll(async () => {
      // The pools are process-local (vitest isolates test files); close them
      // so a completed run never hangs on idle connections. Erasure approval
      // uses the retention pool, which this file now exercises.
      await Promise.all([pool.end(), retentionPool.end()]);
    });

    // ------------------------------------------------------------------
    // 1. Migration set
    // ------------------------------------------------------------------

    describe('migration 0004 schema', () => {
      it('creates flowdoc_transfers and flowdoc_imports with the required columns', async () => {
        const transfers = await pool.query<{
          column_name: string;
          data_type: string;
          is_nullable: string;
        }>(
          `SELECT column_name, data_type, is_nullable
             FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'flowdoc_transfers'`,
        );
        expect(
          transfers.rows.map((row) => row.column_name).sort(),
        ).toEqual(
          [
            'id',
            'request_id',
            'direction',
            'status',
            'error_code',
            'document_id',
            'bucket',
            'key',
            'actor_id',
            'profile',
            'include_history',
            'format_version',
            'source_revision',
            'archive_sha256',
            'byte_size',
            'warnings',
            'created_at',
          ].sort(),
        );
        const transferTypes = new Map(
          transfers.rows.map((row) => [row.column_name, row.data_type]),
        );
        expect(transferTypes.get('id')).toBe('bigint');
        expect(transferTypes.get('include_history')).toBe('boolean');
        expect(transferTypes.get('warnings')).toBe('jsonb');
        expect(transferTypes.get('byte_size')).toBe('bigint');
        expect(transferTypes.get('created_at')).toBe(
          'timestamp with time zone',
        );
        expect(
          transfers.rows.find((row) => row.column_name === 'document_id')
            ?.is_nullable,
        ).toBe('YES');

        const imports = await pool.query<{column_name: string}>(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'flowdoc_imports'`,
        );
        expect(imports.rows.map((row) => row.column_name).sort()).toEqual(
          [
            'id',
            'actor_id',
            'idempotency_key',
            'bucket',
            'key',
            'document_id',
            'title',
            'profile',
            'include_history',
            'source_revision',
            'archive_sha256',
            'status',
            'error_code',
            'warnings',
            'created_at',
            'updated_at',
          ].sort(),
        );
      });

      it('creates the required indexes, including the partial unique idempotency index', async () => {
        const indexes = await pool.query<{
          indexname: string;
          indexdef: string;
        }>(
          `SELECT indexname, indexdef FROM pg_indexes
            WHERE schemaname = current_schema()
              AND tablename IN ('flowdoc_transfers', 'flowdoc_imports')`,
        );
        const names = new Set(indexes.rows.map((row) => row.indexname));
        for (const name of [
          'flowdoc_transfers_document_idx',
          'flowdoc_transfers_actor_idx',
          'flowdoc_transfers_object_idx',
          'flowdoc_imports_status_idx',
          'flowdoc_imports_idempotency_idx',
        ]) {
          expect(names, `missing index ${name}`).toContain(name);
        }

        const idempotency = indexes.rows.find(
          (row) => row.indexname === 'flowdoc_imports_idempotency_idx',
        );
        expect(idempotency?.indexdef).toContain('UNIQUE');
        expect(idempotency?.indexdef).toContain('(actor_id, idempotency_key)');
        // Postgres renders the partial-index predicate in parentheses.
        expect(idempotency?.indexdef).toContain(
          'WHERE (idempotency_key IS NOT NULL)',
        );
      });

      it('enforces the partial idempotency index: same actor+key conflicts, different actors and NULL keys do not', async () => {
        const fixture = await makeFixture();
        try {
          const actorA = uniqueId('fdpg-actor');
          const actorB = uniqueId('fdpg-actor');
          fixture.actorIds.push(actorA, actorB);
          const sharedKey = uniqueId('fdpg-idem');

          await insertImportRow(fixture, {
            actorId: actorA,
            idempotencyKey: sharedKey,
          });
          // Same actor + same idempotency key: the partial unique index
          // rejects the second insert.
          await expect(
            insertImportRow(fixture, {
              actorId: actorA,
              idempotencyKey: sharedKey,
            }),
          ).rejects.toMatchObject({
            code: '23505',
            constraint: 'flowdoc_imports_idempotency_idx',
          });
          // A different actor may use the same idempotency key.
          await insertImportRow(fixture, {
            actorId: actorB,
            idempotencyKey: sharedKey,
          });
          // NULL keys are outside the partial index: repeats are allowed.
          await insertImportRow(fixture, {actorId: actorA});
          await insertImportRow(fixture, {actorId: actorA});

          const kept = await pool.query<{n: number}>(
            `SELECT count(*)::int AS n FROM flowdoc_imports
              WHERE id = ANY($1::text[])`,
            [fixture.importIds],
          );
          expect(kept.rows[0].n).toBe(4);
        } finally {
          await cleanup(fixture);
        }
      });
    });

    // ------------------------------------------------------------------
    // 2. Staging visibility
    // ------------------------------------------------------------------

    describe('staging namespace visibility', () => {
      it('hides __flowdoc_staging__ rows from every read surface while lookalike keys stay visible', async () => {
        const fixture = await makeFixture();
        const stagingId = randomUUID();
        const lookalikeId = randomUUID();
        const normalId = randomUUID();
        const stagingKey = `${FLOWDOC_STAGING_KEY_PREFIX}${randomUUID()}`;
        // A key a LIKE '__flowdoc_staging__%' filter would hide (each _ is a
        // single-character wildcard); the exact prefix comparison must not.
        const lookalikeKey = `xxflowdocAstagingyy/${lookalikeId}`;
        const normalKey = `docs/normal-${normalId}`;
        try {
          await createDocumentRecord(
            stagingId,
            fixture.bucket,
            stagingKey,
            'Staged',
            stateFor(stagingId),
          );
          await createDocumentRecord(
            lookalikeId,
            fixture.bucket,
            lookalikeKey,
            'Lookalike',
            stateFor(lookalikeId),
          );
          await createDocumentRecord(
            normalId,
            fixture.bucket,
            normalKey,
            'Normal',
            stateFor(normalId),
          );
          fixture.documentIds.push(stagingId, lookalikeId, normalId);

          // Deterministic orderings for the listing assertions below.
          await pool.query(
            `UPDATE documents SET updated_at = now() - interval '3 hours'
              WHERE id = $1`,
            [normalId],
          );
          await pool.query(
            `UPDATE documents SET updated_at = now() - interval '2 hours'
              WHERE id = $1`,
            [lookalikeId],
          );

          // Single-document metadata surfaces.
          expect(await getDocument(stagingId)).toBeNull();
          expect(await getDocument(lookalikeId)).toMatchObject({
            id: lookalikeId,
            bucket: fixture.bucket,
            key: lookalikeKey,
          });
          expect(await getDocumentLocation(stagingId)).toBeNull();
          expect(await getDocumentLocation(lookalikeId)).toEqual({
            id: lookalikeId,
            bucket: fixture.bucket,
            key: lookalikeKey,
          });
          expect(await documentExists(stagingId)).toBe(false);
          expect(await documentExists(lookalikeId)).toBe(true);

          // The state surface: the hidden row reads as absent while the
          // lookalike round-trips through the real decrypt path.
          expect(await getDocumentState(stagingId)).toBeNull();
          expect(await getDocumentState(lookalikeId)).toEqual(
            stateFor(lookalikeId),
          );

          // The global listing.
          const listed = (await listDocuments())
            .filter((doc) => doc.bucket === fixture.bucket)
            .map((doc) => doc.key);
          expect(listed.sort()).toEqual([lookalikeKey, normalKey].sort());

          // The by-address lookup.
          expect(await lookupDocument(fixture.bucket, stagingKey)).toBeNull();
          expect(
            await lookupDocument(fixture.bucket, lookalikeKey),
          ).toMatchObject({id: lookalikeId});

          // Both listing batches (keyBatch/updatedBatch behind
          // listBucketDocuments).
          const scope = {bucket: fixture.bucket, prefix: ''};
          const byKey = await listBucketDocuments(scope, fixture.bucket, {
            prefix: '',
            maxKeys: 100,
            sort: 'key',
          });
          expect(byKey.documents.map((doc) => doc.key)).toEqual([
            normalKey,
            lookalikeKey,
          ]);
          expect(byKey.isTruncated).toBe(false);
          const byUpdated = await listBucketDocuments(scope, fixture.bucket, {
            prefix: '',
            maxKeys: 100,
            sort: 'updated',
          });
          expect(byUpdated.documents.map((doc) => doc.key)).toEqual([
            lookalikeKey,
            normalKey,
          ]);

          // Even a prefix that targets the staging namespace hides the row.
          const targeted = await listBucketDocuments(scope, fixture.bucket, {
            prefix: FLOWDOC_STAGING_KEY_PREFIX,
            maxKeys: 10,
            sort: 'key',
          });
          expect(targeted.documents).toEqual([]);
        } finally {
          await cleanup(fixture);
        }
      });

      it('keeps cleanup unfiltered: deleteDocumentRecord reaches the staging row and a staging document blocks bucket deletion', async () => {
        const fixture = await makeFixture();
        const stagingId = randomUUID();
        const stagingKey = `${FLOWDOC_STAGING_KEY_PREFIX}${randomUUID()}`;
        try {
          await createDocumentRecord(
            stagingId,
            fixture.bucket,
            stagingKey,
            'Staged only',
            stateFor(stagingId),
          );
          fixture.documentIds.push(stagingId);

          // Every filtered read says the bucket is empty...
          const scope = {bucket: fixture.bucket, prefix: ''};
          const listing = await listBucketDocuments(scope, fixture.bucket, {
            prefix: '',
            maxKeys: 100,
            sort: 'key',
          });
          expect(listing.documents).toEqual([]);
          expect(await lookupDocument(fixture.bucket, stagingKey)).toBeNull();

          // ...but the bucket-delete emptiness check is deliberately
          // unfiltered and counts the hidden row.
          await expect(deleteBucket(fixture.bucket)).rejects.toMatchObject({
            status: 409,
            code: 'BucketNotEmpty',
          });

          // The import rollback path deletes the hidden row by id.
          expect(await deleteDocumentRecord(stagingId)).toBe(true);
          expect(await deleteDocumentRecord(stagingId)).toBe(false);

          // With the hidden row really gone, the same production function
          // deletes the bucket.
          await deleteBucket(fixture.bucket);
        } finally {
          await cleanup(fixture);
        }
      });
    });

    // ------------------------------------------------------------------
    // 3. Audit
    // ------------------------------------------------------------------

    describe('flowdoc_transfers audit', () => {
      it('inserts every field and reads it back', async () => {
        const fixture = await makeFixture();
        try {
          const requestId = uniqueId('fdpg-req');
          const documentId = randomUUID();
          await recordFlowdocTransfer({
            requestId,
            direction: 'export',
            status: 'success',
            errorCode: null,
            documentId,
            bucket: fixture.bucket,
            key: 'docs/audit.flowdoc',
            actorId: fixture.actor.id,
            profile: 'archive',
            includeHistory: true,
            formatVersion: 1,
            sourceRevision: 42,
            archiveSha256: 'cd'.repeat(32),
            byteSize: 12345,
            warnings: ['history truncated', 'future history timestamp clamped'],
          });

          const full = (
            await pool.query<{
              request_id: string;
              direction: string;
              status: string;
              error_code: string | null;
              document_id: string | null;
              bucket: string;
              key: string | null;
              actor_id: string;
              profile: string;
              include_history: boolean;
              format_version: number;
              source_revision: string | null;
              archive_sha256: string | null;
              byte_size: string | null;
              warnings: string[];
              created_at: Date;
            }>(
              'SELECT * FROM flowdoc_transfers WHERE request_id = $1',
              [requestId],
            )
          ).rows[0];
          expect(full).toMatchObject({
            request_id: requestId,
            direction: 'export',
            status: 'success',
            error_code: null,
            document_id: documentId,
            bucket: fixture.bucket,
            key: 'docs/audit.flowdoc',
            actor_id: fixture.actor.id,
            profile: 'archive',
            include_history: true,
            format_version: 1,
            archive_sha256: 'cd'.repeat(32),
          });
          expect(Number(full.source_revision)).toBe(42);
          expect(Number(full.byte_size)).toBe(12345);
          expect(full.warnings).toEqual([
            'history truncated',
            'future history timestamp clamped',
          ]);
          expect(full.created_at instanceof Date).toBe(true);

          // The fields that are only known on success paths stay null.
          const minimalId = uniqueId('fdpg-req');
          await recordFlowdocTransfer({
            requestId: minimalId,
            direction: 'import',
            status: 'denied',
            errorCode: 'AccessDenied',
            documentId: null,
            bucket: fixture.bucket,
            key: null,
            actorId: fixture.actor.id,
            profile: 'content',
            includeHistory: false,
            formatVersion: 1,
            sourceRevision: null,
            archiveSha256: null,
            byteSize: null,
            warnings: [],
          });
          const minimal = (
            await pool.query(
              'SELECT * FROM flowdoc_transfers WHERE request_id = $1',
              [minimalId],
            )
          ).rows[0];
          expect(minimal).toMatchObject({
            direction: 'import',
            status: 'denied',
            error_code: 'AccessDenied',
            document_id: null,
            key: null,
            source_revision: null,
            archive_sha256: null,
            byte_size: null,
          });
          expect(minimal.warnings).toEqual([]);
        } finally {
          await cleanup(fixture);
        }
      });

      it('propagates database failures instead of silently losing the audit row', async () => {
        const fixture = await makeFixture();
        try {
          const requestId = uniqueId('fdpg-req');
          const input: FlowdocTransferAuditInput = {
            requestId,
            // A value outside the migration's CHECK constraints must fail
            // the insert and reach the caller (audit is part of the
            // operation, never a swallowed side effect).
            direction: 'sideways' as FlowdocTransferAuditInput['direction'],
            status: 'success',
            errorCode: null,
            documentId: null,
            bucket: fixture.bucket,
            key: null,
            actorId: fixture.actor.id,
            profile: 'archive',
            includeHistory: false,
            formatVersion: 1,
            sourceRevision: null,
            archiveSha256: null,
            byteSize: null,
            warnings: [],
          };
          await expect(recordFlowdocTransfer(input)).rejects.toMatchObject({
            code: '23514',
          });
          const rows = await pool.query(
            'SELECT * FROM flowdoc_transfers WHERE request_id = $1',
            [requestId],
          );
          expect(rows.rows).toEqual([]);
        } finally {
          await cleanup(fixture);
        }
      });
    });

    // ------------------------------------------------------------------
    // 4. Import lifecycle
    // ------------------------------------------------------------------

    describe('flowdoc_imports lifecycle', () => {
      it('imports through the real staging lifecycle, publishes the final location, and replays idempotently', async () => {
        const fixture = await makeFixture();
        try {
          const {bytes} = await buildFlowdoc(
            makeBuildInput({profile: 'archive', assets: 0}),
          );
          const key = `imports/doc-${randomUUID()}.flowdoc`;
          const idempotencyKey = uniqueId('fdpg-idem');
          const options: ImportFlowdocOptions = {
            bucket: fixture.bucket,
            key,
            mode: 'new',
            includeHistory: false,
            limits: LIMITS,
            idempotencyKey,
          };
          const requestId = uniqueId('fdpg-req');

          const result = await importFlowdoc(
            bytes,
            {...options, requestId},
            fixture.actor,
          );
          const documentId = result.document.id;
          fixture.documentIds.push(documentId);

          // Published at the requested destination.
          expect(result.document).toMatchObject({
            bucket: fixture.bucket,
            key,
          });
          expect(await lookupDocument(fixture.bucket, key)).toMatchObject({
            id: documentId,
          });

          // The staging row flipped to ready and points at the document.
          const staging = (
            await pool.query<{
              status: string;
              document_id: string | null;
              bucket: string;
              key: string;
            }>(
              `SELECT status, document_id, bucket, key FROM flowdoc_imports
                WHERE actor_id = $1 AND idempotency_key = $2`,
              [fixture.actor.id, idempotencyKey],
            )
          ).rows[0];
          expect(staging).toMatchObject({
            status: 'ready',
            document_id: documentId,
            bucket: fixture.bucket,
            key,
          });

          // No document row is left under the reserved namespace.
          const leftover = await pool.query(
            `SELECT id FROM documents
              WHERE bucket = $1 AND ${stagingKeyPredicate('key')}`,
            [fixture.bucket, FLOWDOC_STAGING_KEY_PREFIX],
          );
          expect(leftover.rows).toEqual([]);

          // Comments and the final version were written against the
          // document (thread ids are remapped by planImport).
          const threads = await listCommentThreads(documentId);
          expect(threads).toHaveLength(1);
          expect(threads[0].body).toBe('This clause needs legal review.');
          const versions = await pool.query<{summary: string}>(
            'SELECT summary FROM document_versions WHERE document_id = $1',
            [documentId],
          );
          expect(versions.rows.map((row) => row.summary)).toEqual([
            'Imported from FlowDoc',
          ]);

          // The success audit row.
          const audit = (
            await pool.query<{
              status: string;
              direction: string;
              error_code: string | null;
              document_id: string | null;
            }>(
              `SELECT status, direction, error_code, document_id
                 FROM flowdoc_transfers WHERE request_id = $1`,
              [requestId],
            )
          ).rows[0];
          expect(audit).toMatchObject({
            status: 'success',
            direction: 'import',
            error_code: null,
            document_id: documentId,
          });

          // Idempotent replay: the same actor, key, and bytes return the
          // same document and write a second success audit row — never a
          // second document.
          const replayRequestId = uniqueId('fdpg-req');
          const replay = await importFlowdoc(
            bytes,
            {...options, requestId: replayRequestId},
            fixture.actor,
          );
          expect(replay.document.id).toBe(documentId);
          expect(replay.warnings).toEqual(result.warnings);
          const documents = await pool.query(
            'SELECT id FROM documents WHERE id = $1',
            [documentId],
          );
          expect(documents.rows).toHaveLength(1);
          const audits = await pool.query(
            `SELECT request_id FROM flowdoc_transfers
              WHERE request_id IN ($1, $2) AND status = 'success'`,
            [requestId, replayRequestId],
          );
          expect(audits.rows).toHaveLength(2);
        } finally {
          await cleanup(fixture);
        }
      });

      it('marks a conflicting import failed and invisible, then adopts the row on retry', async () => {
        const fixture = await makeFixture();
        try {
          const {bytes} = await buildFlowdoc(
            makeBuildInput({profile: 'archive', assets: 0}),
          );
          const takenKey = `imports/taken-${randomUUID()}`;
          const guardId = randomUUID();
          await createDocumentRecord(
            guardId,
            fixture.bucket,
            takenKey,
            'Guard',
            stateFor(guardId),
          );
          fixture.documentIds.push(guardId);

          const idempotencyKey = uniqueId('fdpg-idem');
          const failedRequestId = uniqueId('fdpg-req');

          // The destination is occupied: the import must fail without
          // leaving any visible or hidden document behind.
          await expect(
            importFlowdoc(
              bytes,
              {
                bucket: fixture.bucket,
                key: takenKey,
                mode: 'new',
                includeHistory: false,
                limits: LIMITS,
                idempotencyKey,
                requestId: failedRequestId,
              },
              fixture.actor,
            ),
          ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});

          const failed = (
            await pool.query<{
              id: string;
              status: string;
              error_code: string | null;
              document_id: string | null;
            }>(
              `SELECT id, status, error_code, document_id FROM flowdoc_imports
                WHERE actor_id = $1 AND idempotency_key = $2`,
              [fixture.actor.id, idempotencyKey],
            )
          ).rows[0];
          expect(failed).toMatchObject({
            status: 'failed',
            error_code: 'KeyAlreadyExists',
          });
          // The row keeps the document id it planned but never created;
          // the retry and janitor paths use that reference for cleanup.
          const plannedDocumentId = failed.document_id;
          expect(plannedDocumentId).toBeTruthy();
          const planned = await pool.query(
            'SELECT id FROM documents WHERE id = $1',
            [plannedDocumentId],
          );
          expect(planned.rows).toEqual([]);

          const failedAudit = (
            await pool.query<{
              status: string;
              error_code: string | null;
              document_id: string | null;
            }>(
              `SELECT status, error_code, document_id FROM flowdoc_transfers
                WHERE request_id = $1`,
              [failedRequestId],
            )
          ).rows[0];
          expect(failedAudit).toMatchObject({
            status: 'failure',
            error_code: 'KeyAlreadyExists',
            document_id: plannedDocumentId,
          });

          // Retrying the same idempotency key with a free destination
          // adopts the failed row (after cleaning its stale reference) and
          // succeeds with a fresh document.
          const retryKey = `imports/retry-${randomUUID()}`;
          const retryRequestId = uniqueId('fdpg-req');
          const retry = await importFlowdoc(
            bytes,
            {
              bucket: fixture.bucket,
              key: retryKey,
              mode: 'new',
              includeHistory: false,
              limits: LIMITS,
              idempotencyKey,
              requestId: retryRequestId,
            },
            fixture.actor,
          );
          fixture.documentIds.push(retry.document.id);
          expect(retry.document).toMatchObject({
            bucket: fixture.bucket,
            key: retryKey,
          });
          expect(retry.document.id).not.toBe(plannedDocumentId);

          const adopted = (
            await pool.query<{
              id: string;
              status: string;
              document_id: string | null;
              key: string;
            }>(
              `SELECT id, status, document_id, key FROM flowdoc_imports
                WHERE actor_id = $1 AND idempotency_key = $2`,
              [fixture.actor.id, idempotencyKey],
            )
          ).rows[0];
          expect(adopted).toMatchObject({
            id: failed.id,
            status: 'ready',
            document_id: retry.document.id,
            key: retryKey,
          });
          const retryAudit = (
            await pool.query<{status: string}>(
              'SELECT status FROM flowdoc_transfers WHERE request_id = $1',
              [retryRequestId],
            )
          ).rows[0];
          expect(retryAudit).toMatchObject({status: 'success'});
        } finally {
          await cleanup(fixture);
        }
      });

      it.each(['tree-content','export','asset','comment'] as const)('denies a real %s tombstone before staging or document/media writes',async (resourceKind) => {
        const fixture = await makeFixture();
        const sourceDocumentId = randomUUID();
        const archiveSha256 = {value: ''};
        let locator = '';
        try {
          const input = makeBuildInput({
            profile: 'archive',assets: 1,document: makeBuildDocument({assetId: BUILD_ASSET_ID}),
          });
          input.source = {...input.source,documentId: sourceDocumentId};
          const {bytes} = await buildFlowdoc(input);
          archiveSha256.value = createHash('sha256').update(bytes).digest('hex');
          locator = resourceKind === 'tree-content'
            ? sourceDocumentId
            : resourceKind === 'export'
              ? `export-${archiveSha256.value}`
              : resourceKind === 'comment'
                ? `${sourceDocumentId}/c-1`
                : `${sourceDocumentId}/${BUILD_ASSET_ID}`;
          const locatorHash = privacyHmac(`locator\0${resourceKind}\0${locator}`);
          await pool.query(`INSERT INTO tree_tombstones(resource_kind,locator_hash,document_id,reason_code,
              requested_by,approved_by,requested_at,receipt_hash)
            VALUES($1,$2,$3,'owner-request','test','test',now(),$4)`,
            [resourceKind,locatorHash,sourceDocumentId,'f'.repeat(64)]);
          const key = `imports/tombstoned-${resourceKind}-${randomUUID()}`;
          await expect(importFlowdoc(bytes,{
            bucket: fixture.bucket,key,mode: 'new',includeHistory: false,limits: LIMITS,requestId: uniqueId('fdpg-req'),
          },fixture.actor)).rejects.toMatchObject({status: 409,code: 'BackupReturnTombstonedResource'});
          expect((await pool.query('SELECT 1 FROM flowdoc_imports WHERE actor_id=$1',[fixture.actor.id])).rows).toEqual([]);
          expect((await pool.query('SELECT 1 FROM documents WHERE bucket=$1',[fixture.bucket])).rows).toEqual([]);
        } finally {
          const locatorHash = locator === '' ? '' : privacyHmac(`locator\0${resourceKind}\0${locator}`);
          if (locatorHash !== '') await pool.query('DELETE FROM tree_tombstones WHERE resource_kind=$1 AND locator_hash=$2',[resourceKind,locatorHash]);
          await cleanup(fixture);
        }
      });

      it('refuses a backup containing a comment thread erased through the privacy workflow and writes nothing', async () => {
        const fixture = await makeFixture();
        const suffix = randomUUID().replaceAll('-', '');
        const treeId = randomUUID();
        const contentId = randomUUID();
        const threadId = 'c-1';
        const replyId = 'r-1';
        const threadBody = `erased-thread-${suffix}`;
        const replyBody = `erased-reply-${suffix}`;
        const documents = [treeId, contentId];
        let erasureId: string | undefined;
        try {
          await createDocumentRecord(
            treeId,
            fixture.bucket,
            `trees/${suffix}`,
            'Privacy tree',
            stateFor(treeId),
          );
          await createDocumentRecord(
            contentId,
            fixture.bucket,
            `content/${suffix}`,
            'Privacy content',
            stateFor(contentId),
          );
          fixture.documentIds.push(treeId, contentId);
          await pool.query('INSERT INTO document_trees(document_id) VALUES($1)', [treeId]);
          await pool.query(
            'INSERT INTO document_tree_content(content_document_id,tree_document_id) VALUES($1,$2)',
            [contentId, treeId],
          );
          await pool.query(
            `INSERT INTO comment_threads(id,document_id,quote,body,author_id,author_name)
             VALUES($1,$2,'quote',$3,'author','Author')`,
            [threadId, contentId, threadBody],
          );
          await pool.query(
            `INSERT INTO comment_replies(id,thread_id,body,author_id,author_name)
             VALUES($1,$2,$3,'author','Author')`,
            [replyId, threadId, replyBody],
          );

          const claims = {
            actor: {id: `fdpg-owner-${suffix}`, name: 'Owner'},
            bucket: fixture.bucket,
            prefix: '',
            role: 'owner' as const,
            treeGrants: [
              {treeId, bucket: fixture.bucket, prefix: '', role: 'owner' as const},
            ],
          };
          const requested = await requestErasure({
            resourceKind: 'comment',
            resourceLocator: `${contentId}/${threadId}`,
            idempotencyKey: `fdpg-erasure-${suffix}`,
            reasonCode: 'owner-request',
            claims,
          });
          erasureId = requested.erasureId;
          await approveErasure({
            erasureId,
            administrator: {id: `fdpg-privacy-${suffix}`, name: 'Privacy'},
            expectedRequestHash: await loadErasureRequestHash(erasureId),
          });
          // The thread and its replies are really gone before the backup is
          // imported, so a successful import would prove resurrection.
          expect(
            (
              await pool.query('SELECT 1 FROM comment_threads WHERE body=$1', [
                threadBody,
              ])
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await pool.query('SELECT 1 FROM comment_replies WHERE body=$1', [
                replyBody,
              ])
            ).rowCount,
          ).toBe(0);

          const base = makeThread();
          const reply = base.replies[0]!;
          const input = makeBuildInput({
            profile: 'archive',
            assets: 1,
            document: makeBuildDocument({assetId: BUILD_ASSET_ID}),
            comments: {
              threads: [
                {
                  ...base,
                  id: threadId,
                  body: threadBody,
                  replies: [{...reply, id: replyId, body: replyBody}],
                },
              ],
            },
          });
          input.source = {...input.source, documentId: contentId};
          const {bytes} = await buildFlowdoc(input);

          await expect(
            importFlowdoc(
              bytes,
              {
                bucket: fixture.bucket,
                key: `imports/erased-comment-${suffix}`,
                mode: 'new',
                includeHistory: false,
                limits: LIMITS,
                requestId: uniqueId('fdpg-req'),
              },
              fixture.actor,
            ),
          ).rejects.toMatchObject({
            status: 409,
            code: 'BackupReturnTombstonedResource',
          });

          // No staging row, hidden/final document, media row, thread, or reply
          // was written: admission ran before every import side effect.
          expect(
            (
              await pool.query('SELECT 1 FROM flowdoc_imports WHERE actor_id=$1', [
                fixture.actor.id,
              ])
            ).rows,
          ).toEqual([]);
          expect(
            (
              await pool.query('SELECT id FROM documents WHERE bucket=$1 ORDER BY id', [
                fixture.bucket,
              ])
            ).rows.map((row: {id: string}) => row.id),
          ).toEqual([...documents].sort());
          expect(
            (
              await pool.query('SELECT 1 FROM comment_threads WHERE body=$1', [
                threadBody,
              ])
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await pool.query('SELECT 1 FROM comment_replies WHERE body=$1', [
                replyBody,
              ])
            ).rowCount,
          ).toBe(0);
          expect(
            (
              await pool.query(
                `SELECT 1 FROM document_assets a JOIN documents d ON d.id=a.document_id
                  WHERE d.bucket=$1`,
                [fixture.bucket],
              )
            ).rowCount,
          ).toBe(0);
        } finally {
          if (erasureId !== undefined) {
            await pool.query(
              'DELETE FROM tree_tombstones WHERE locator_hash=(SELECT locator_hash FROM tree_erasure_requests WHERE id=$1)',
              [erasureId],
            );
            await pool.query('DELETE FROM tree_erasure_requests WHERE id=$1', [
              erasureId,
            ]);
          }
          await pool
            .query(
              'DELETE FROM tree_artifact_copies WHERE target_document_id=ANY($1::text[]) OR tree_document_id=ANY($1::text[])',
              [documents],
            )
            .catch(() => undefined);
          await deleteTreeFixtures(documents).catch(() => undefined);
          await cleanup(fixture);
        }
      });

      it('sweeps an abandoned staging row and finishes a failed row cleanup through the real janitor', async () => {
        const fixture = await makeFixture();
        try {
          // Claim phase: a staging row older than the staleness window
          // whose document still exists under the hidden namespace.
          const abandonedDocumentId = randomUUID();
          await createDocumentRecord(
            abandonedDocumentId,
            fixture.bucket,
            `${FLOWDOC_STAGING_KEY_PREFIX}${randomUUID()}`,
            'Abandoned import',
            stateFor(abandonedDocumentId),
          );
          fixture.documentIds.push(abandonedDocumentId);
          const abandonedImportId = await insertImportRow(fixture, {
            documentId: abandonedDocumentId,
            status: 'staging',
          });
          await pool.query(
            `UPDATE flowdoc_imports SET updated_at = now() - interval '2 hours'
              WHERE id = $1`,
            [abandonedImportId],
          );

          // A second, equally stale row that is NOT in the sweep scope: the
          // janitor must never claim, audit, or clean it — even when the
          // test database is shared with unrelated rows.
          const unrelatedDocumentId = randomUUID();
          await createDocumentRecord(
            unrelatedDocumentId,
            fixture.bucket,
            `${FLOWDOC_STAGING_KEY_PREFIX}${randomUUID()}`,
            'Unrelated import',
            stateFor(unrelatedDocumentId),
          );
          fixture.documentIds.push(unrelatedDocumentId);
          const unrelatedImportId = await insertImportRow(fixture, {
            documentId: unrelatedDocumentId,
            status: 'staging',
          });
          await pool.query(
            `UPDATE flowdoc_imports SET updated_at = now() - interval '2 hours'
              WHERE id = $1`,
            [unrelatedImportId],
          );

          // The sweep is scoped to the fixture's own row; production calls
          // omit importIds and sweep globally.
          const swept = await sweepStaleImports({
            importIds: [abandonedImportId],
          });
          expect(swept).toBe(1);

          const claimed = (
            await pool.query<{
              status: string;
              error_code: string | null;
              document_id: string | null;
            }>(
              'SELECT status, error_code, document_id FROM flowdoc_imports WHERE id = $1',
              [abandonedImportId],
            )
          ).rows[0];
          expect(claimed).toMatchObject({
            status: 'failed',
            error_code: 'StaleImportSwept',
            document_id: null,
          });
          // The hidden document was removed by the sweep's verified cleanup
          // (raw check: the staging filter would hide a surviving row too).
          expect(await documentRowExists(abandonedDocumentId)).toBe(false);
          // The claim was audited exactly once for this actor — and the
          // unrelated stale row was not claimed, so it contributed no
          // audit row.
          const sweepAudit = await pool.query(
            `SELECT status FROM flowdoc_transfers
              WHERE actor_id = $1 AND error_code = 'StaleImportSwept'`,
            [fixture.actor.id],
          );
          expect(sweepAudit.rows).toHaveLength(1);

          // The unrelated row is untouched: still staging, still hidden,
          // and its document row still exists (raw check — the staging
          // filter would read it as absent either way).
          const unrelated = (
            await pool.query<{status: string; document_id: string}>(
              'SELECT status, document_id FROM flowdoc_imports WHERE id = $1',
              [unrelatedImportId],
            )
          ).rows[0];
          expect(unrelated).toEqual({
            status: 'staging',
            document_id: unrelatedDocumentId,
          });
          expect(await documentRowExists(unrelatedDocumentId)).toBe(true);

          // Retry phase: a failed row that still references its document is
          // the remnant of an unfinished cleanup; the next scoped sweep
          // finishes it and clears the reference.
          const stuckDocumentId = randomUUID();
          await createDocumentRecord(
            stuckDocumentId,
            fixture.bucket,
            `${FLOWDOC_STAGING_KEY_PREFIX}${randomUUID()}`,
            'Stuck cleanup',
            stateFor(stuckDocumentId),
          );
          fixture.documentIds.push(stuckDocumentId);
          const stuckImportId = await insertImportRow(fixture, {
            documentId: stuckDocumentId,
            status: 'failed',
            errorCode: 'KeyAlreadyExists',
          });

          const secondSwept = await sweepStaleImports({
            importIds: [stuckImportId],
          });
          // Nothing in this scope was claimable (the row is failed, not
          // staging); the retry phase still finishes its cleanup.
          expect(secondSwept).toBe(0);
          const cleared = (
            await pool.query<{
              status: string;
              document_id: string | null;
            }>(
              'SELECT status, document_id FROM flowdoc_imports WHERE id = $1',
              [stuckImportId],
            )
          ).rows[0];
          expect(cleared).toMatchObject({status: 'failed', document_id: null});
          expect(await documentRowExists(stuckDocumentId)).toBe(false);

          // The unrelated stale row survived this sweep untouched as well.
          const unrelatedAfter = (
            await pool.query<{status: string; document_id: string}>(
              'SELECT status, document_id FROM flowdoc_imports WHERE id = $1',
              [unrelatedImportId],
            )
          ).rows[0];
          expect(unrelatedAfter).toEqual({
            status: 'staging',
            document_id: unrelatedDocumentId,
          });
          expect(await documentRowExists(unrelatedDocumentId)).toBe(true);
        } finally {
          await cleanup(fixture);
        }
      });

      it('never lets a stale failed-generation clear or reset touch a newer attempt', async () => {
        const fixture = await makeFixture();
        try {
          const olderDocumentId = randomUUID();
          const newerDocumentId = randomUUID();
          const importId = await insertImportRow(fixture, {
            documentId: olderDocumentId,
            status: 'failed',
            errorCode: 'KeyAlreadyExists',
          });

          // The generation a delayed cleanup would have captured: the
          // exact Postgres text of updated_at. A JS Date would drop the
          // microseconds this fence depends on.
          const stale = (
            await pool.query<{updated_at_text: string}>(
              `SELECT updated_at::text AS updated_at_text
                 FROM flowdoc_imports WHERE id = $1`,
              [importId],
            )
          ).rows[0];
          const staleGeneration = stale.updated_at_text;

          // A newer attempt adopts the row while the stale cleanup is in
          // flight (the production reset that won the race).
          await pool.query(
            `UPDATE flowdoc_imports
                SET status = 'staging', document_id = $2, updated_at = now()
              WHERE id = $1`,
            [importId, newerDocumentId],
          );

          // The guarded statements below are copied verbatim from
          // clearFailedImportDocument() and the failed-row reset in
          // startStagingImport() (import-service.ts). The mocked-pool unit
          // tests pin their shape; this test pins the database semantics
          // they rely on: the microsecond-exact updated_at text
          // round-trip and IS NOT DISTINCT FROM on a nullable document_id.
          // If those production statements are ever reworded, the copies
          // here MUST be updated to match — deliberately no production
          // export exists for them.

          // A stale clear (old document id + old generation) matches
          // nothing.
          const staleClear = await pool.query(
            `UPDATE flowdoc_imports
                SET document_id = NULL, updated_at = now()
              WHERE id = $1
                AND status = 'failed'
                AND document_id IS NOT DISTINCT FROM $2
                AND updated_at = $3::timestamptz`,
            [importId, olderDocumentId, staleGeneration],
          );
          expect(staleClear.rowCount).toBe(0);

          // A stale reset (old generation) matches nothing either.
          const staleReset = await pool.query<{id: string}>(
            `UPDATE flowdoc_imports
                SET status = 'staging', bucket = $2, key = $3, document_id = $4,
                    title = $5, profile = $6, include_history = $7,
                    source_revision = $8, archive_sha256 = $9,
                    warnings = '[]'::jsonb, error_code = NULL, updated_at = now()
              WHERE id = $1
                AND status = 'failed'
                AND document_id IS NOT DISTINCT FROM $10
                AND updated_at = $11::timestamptz
              RETURNING id`,
            [
              importId,
              fixture.bucket,
              `imports/${importId}`,
              randomUUID(),
              'Newer attempt',
              'archive',
              false,
              7,
              'ef'.repeat(32),
              olderDocumentId,
              staleGeneration,
            ],
          );
          expect(staleReset.rows).toEqual([]);

          // The newer attempt's row is untouched.
          const afterStale = (
            await pool.query<{status: string; document_id: string}>(
              'SELECT status, document_id FROM flowdoc_imports WHERE id = $1',
              [importId],
            )
          ).rows[0];
          expect(afterStale).toEqual({
            status: 'staging',
            document_id: newerDocumentId,
          });

          // A fence captured at the CURRENT generation does win: the newer
          // attempt failed too, and its cleanup clears the new reference.
          await pool.query(
            `UPDATE flowdoc_imports SET status = 'failed' WHERE id = $1`,
            [importId],
          );
          const current = (
            await pool.query<{updated_at_text: string}>(
              `SELECT updated_at::text AS updated_at_text
                 FROM flowdoc_imports WHERE id = $1`,
              [importId],
            )
          ).rows[0];
          const freshClear = await pool.query(
            `UPDATE flowdoc_imports
                SET document_id = NULL, updated_at = now()
              WHERE id = $1
                AND status = 'failed'
                AND document_id IS NOT DISTINCT FROM $2
                AND updated_at = $3::timestamptz`,
            [importId, newerDocumentId, current.updated_at_text],
          );
          expect(freshClear.rowCount).toBe(1);
          const cleared = (
            await pool.query<{
              status: string;
              document_id: string | null;
            }>(
              'SELECT status, document_id FROM flowdoc_imports WHERE id = $1',
              [importId],
            )
          ).rows[0];
          expect(cleared).toEqual({status: 'failed', document_id: null});
        } finally {
          await cleanup(fixture);
        }
      });
    });

    // ------------------------------------------------------------------
    // 5. Comment/version persistence helpers
    // ------------------------------------------------------------------

    describe('import persistence helpers', () => {
      it('insertImportedCommentThreads preserves explicit timestamps, resolved state, and anchors', async () => {
        const fixture = await makeFixture();
        const documentId = randomUUID();
        try {
          await createDocumentRecord(
            documentId,
            fixture.bucket,
            `docs/comments-${randomUUID()}`,
            'Imported comments',
            stateFor(documentId),
          );
          fixture.documentIds.push(documentId);

          const createdAt = '2024-05-04T10:11:12.345Z';
          const updatedAt = '2024-05-06T09:08:07.654Z';
          const replyCreatedAt = '2024-05-05T01:02:03.456Z';
          const imageAssetId = randomUUID();
          const threads: FlowdocCommentThread[] = [
            {
              id: 'fdpg-thread-1',
              quote: 'See the image',
              body: 'This clause needs legal review.',
              author: {id: 'author-1', name: 'Clause Reviewer', color: '#7c3aed'},
              anchor: {kind: 'text'},
              // createCommentThread would default resolved to false; an
              // imported resolved thread must stay resolved.
              resolved: true,
              createdAt,
              updatedAt,
              replies: [
                {
                  id: 'fdpg-reply-1',
                  body: 'Assign to legal',
                  author: {id: 'author-2', name: 'Second Reviewer'},
                  createdAt: replyCreatedAt,
                },
              ],
            },
            {
              id: 'fdpg-thread-2',
              quote: '',
              body: 'Is this the latest revision?',
              author: {id: 'author-1', name: 'Clause Reviewer'},
              anchor: {kind: 'image', assetId: imageAssetId, x: 0.5, y: 0.25},
              resolved: false,
              createdAt,
              updatedAt,
              replies: [],
            },
          ];

          await insertImportedCommentThreads(documentId, threads);

          const stored = await listCommentThreads(documentId);
          expect(stored).toHaveLength(2);
          const first = stored.find(
            (thread) => thread.id === 'fdpg-thread-1',
          );
          expect(first?.resolved).toBe(true);
          expect(first?.createdAt).toBe(createdAt);
          expect(first?.updatedAt).toBe(updatedAt);
          expect(first?.author).toEqual({
            id: 'author-1',
            name: 'Clause Reviewer',
            color: '#7c3aed',
          });
          expect(first?.replies).toEqual([
            {
              id: 'fdpg-reply-1',
              threadId: 'fdpg-thread-1',
              body: 'Assign to legal',
              author: {id: 'author-2', name: 'Second Reviewer'},
              createdAt: replyCreatedAt,
            },
          ]);
          expect(
            stored.find((thread) => thread.id === 'fdpg-thread-2')?.anchor,
          ).toEqual({kind: 'image', assetId: imageAssetId, x: 0.5, y: 0.25});

          // A bad row rolls back the whole set: nothing from a partially
          // applied import survives.
          await expect(
            insertImportedCommentThreads(documentId, [
              {...threads[0], id: 'fdpg-thread-3', replies: []},
              {...threads[0], id: 'fdpg-thread-1', replies: []},
            ]),
          ).rejects.toMatchObject({code: '23505'});
          expect(
            (await listCommentThreads(documentId)).find(
              (thread) => thread.id === 'fdpg-thread-3',
            ),
          ).toBeUndefined();
        } finally {
          await cleanup(fixture);
        }
      });

      it('insertVersionAt writes the explicit created_at and listVersionStates returns latest-N ascending with decrypted states', async () => {
        const fixture = await makeFixture();
        const documentId = randomUUID();
        try {
          await createDocumentRecord(
            documentId,
            fixture.bucket,
            `docs/history-${randomUUID()}`,
            'Imported history',
            stateFor(documentId),
          );
          fixture.documentIds.push(documentId);
          const actor: Actor = {id: 'history-actor', name: 'Historian'};

          const firstAt = new Date('2021-03-04T05:06:07.123Z');
          const secondAt = new Date('2021-03-05T05:06:07.123Z');
          const thirdAt = new Date('2021-03-06T05:06:07.123Z');
          const firstState = Buffer.from('flowdoc-pg-version-1');
          const secondState = Buffer.from('flowdoc-pg-version-2');
          const thirdState = Buffer.from('flowdoc-pg-version-3');

          await insertVersionAt(
            documentId,
            actor,
            [actor],
            'First',
            firstState,
            firstAt,
          );
          await insertVersionAt(
            documentId,
            actor,
            [actor],
            'Second',
            secondState,
            secondAt,
          );
          await insertVersionAt(
            documentId,
            actor,
            [actor],
            'Third',
            thirdState,
            thirdAt,
          );

          // The explicit created_at values are stored verbatim, not
          // defaulted to now().
          const rows = await pool.query<{
            summary: string;
            created_at: Date;
          }>(
            `SELECT summary, created_at FROM document_versions
              WHERE document_id = $1 ORDER BY created_at ASC`,
            [documentId],
          );
          expect(
            rows.rows.map((row) => [
              row.summary,
              new Date(row.created_at).toISOString(),
            ]),
          ).toEqual([
            ['First', firstAt.toISOString()],
            ['Second', secondAt.toISOString()],
            ['Third', thirdAt.toISOString()],
          ]);

          // Latest two, oldest first, decrypted through the real document
          // key.
          const latest = await listVersionStates(documentId, 2);
          expect(latest.map((version) => version.summary)).toEqual([
            'Second',
            'Third',
          ]);
          expect(latest.map((version) => version.createdAt)).toEqual([
            secondAt.toISOString(),
            thirdAt.toISOString(),
          ]);
          expect(latest[0].state).toEqual(secondState);
          expect(latest[1].state).toEqual(thirdState);
          expect(latest[0].actor).toEqual(actor);

          // The WHERE EXISTS guard makes a history write for a document
          // that does not exist a no-op (the pending-flush race), never an
          // error. The summary is unique so unrelated rows (a shared test
          // database) cannot make this assertion pass or fail spuriously.
          const ghostSummary = `fdpg-ghost-${randomUUID()}`;
          await insertVersionAt(
            randomUUID(),
            actor,
            [actor],
            ghostSummary,
            Buffer.from('flowdoc-pg-ghost'),
            firstAt,
          );
          const ghost = await pool.query(
            'SELECT id FROM document_versions WHERE summary = $1',
            [ghostSummary],
          );
          expect(ghost.rows).toEqual([]);
        } finally {
          await cleanup(fixture);
        }
      });
    });
  },
);
