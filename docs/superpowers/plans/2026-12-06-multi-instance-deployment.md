# Multi-instance FlowDoc Deployment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run FlowDoc as several application instances with no client or document affinity, one live document across instances via Redis fan-out, Postgres as the correctness authority, graceful failure and drain behaviour, and automated proof of multi-instance correctness and resilience.

**Architecture:** Add the Hocuspocus Redis extension for per-document update/awareness fan-out. Keep Postgres as source of truth; serialize snapshot, history, and agent writes with Postgres advisory locks, merge concurrent states, dedupe history by state hash, and order history by a per-document sequence. Add readiness/drain, Redis subscription fencing, lifecycle notifications, metrics, and a Docker-based multi-instance proof harness. Approach C (per-document owner lease) remains a future seam.

**Tech Stack:** Node 22, TypeScript, Express 5, Hocuspocus 4.9.0, `@hocuspocus/extension-redis` 4.9.0, Yjs 13, Postgres 16, open-source Redis/Valkey with Sentinel, OpenBao, S3-compatible storage, Vitest, Docker Compose, Nomad HCL.

**Spec:** `docs/superpowers/specs/2026-12-06-multi-instance-deployment-design.md`

## Global Constraints

- Node `>=22`; Hocuspocus packages stay at `4.9.0`.
- No sticky sessions, no affinity cookie, no document-to-instance routing.
- Any instance may accept any client; reconnects may land anywhere.
- Postgres is the source of truth and the lock authority. Redis is transport, not storage.
- Redis/Valkey uses Sentinel, not Redis Cluster. TLS and ACLs in production.
- The first cutover is stop-the-world: all v1 instances drained, migration `0007` applied, then v2 starts. Mixed v1/v2 is refused by the deployment procedure.
- `AUTH_MODE=jwt`, `ENCRYPTION_PROVIDER=openbao`, `STORAGE_PROVIDER=s3`, `AUTO_MIGRATE=false`, `ALLOW_PENDING_MIGRATIONS=false` in production.
- No new datastore beyond Redis/Valkey. No NATS, Kafka, or custom Yjs provider.
- Every mutating path that can race across instances takes a Postgres document lock.
- History records the post-merge persisted state; history ordering uses `version_seq`, never wall-clock comparisons.
- Zero committed-edit loss independent of clients is out of scope; accepted history RPO ≤5s and content RPO ≤5s without a surviving client.
- All new behaviour is covered by unit tests and, where it crosses processes, the multi-instance harness.

## Review Focus

- Two editors on different instances type inside the same history coalescing window; the recorded version must contain both edits and appear once, not two partial versions.
- Redis `PING` succeeds but the document subscription stops delivering; the instance must fence itself and stop accepting edits within 6s, not silently split the room.
- A v1 instance writes during the first cutover after a v2 vector-aware store; the deployment must prevent any mixed-version window.
- A document is deleted or its key is rotated while another instance has the room open; that instance must evict the room and close connections, not keep serving decrypted state.
- Postgres fails over mid-store; retries must not duplicate history or regress the document state.

---

### Task 1: Instance identity, drain state, readiness, and health listeners

**Files:**
- Create: `packages/server/src/instance.ts`
- Create: `packages/server/src/readiness.ts`
- Create: `packages/server/src/ws-health.ts`
- Modify: `packages/server/src/env.ts`
- Modify: `packages/server/src/api.ts` (health/ready routes)
- Modify: `packages/server/src/index.ts` (start WS health server)
- Test: `packages/server/src/instance.test.ts`
- Test: `packages/server/src/readiness.test.ts`
- Test: `packages/server/src/ws-health.test.ts`

**Interfaces:**
- Produces:
```ts
export type DependencyName = 'postgres' | 'redis' | 'openbao' | 's3';
export type DependencyHealth = {ok: boolean; checkedAt: number; error?: string};
export type InstanceState = {
  readonly id: string;
  readonly dc: string;
  draining: boolean;
  dependencies: Partial<Record<DependencyName, DependencyHealth>>;
};
export function createInstanceState(input: {id: string; dc: string}): InstanceState;
export function getInstanceState(): InstanceState;
export function beginDrain(state: InstanceState): void;

export type ReadinessCheck = {ok: boolean; error?: string};
export type ReadinessResult = {ready: boolean; checks: Record<string, ReadinessCheck>};
export type Readiness = {
  api(): Promise<ReadinessResult>;
  websocket(): Promise<ReadinessResult>;
};
export function createReadiness(input: {
  instance: InstanceState;
  postgres: () => Promise<boolean>;
  redis: () => Promise<boolean>;
  migrations: () => Promise<boolean>;
}): Readiness;
```
- `createApi` gains an optional third argument:
```ts
export type ApiOptions = {readiness?: Readiness; instance?: InstanceState};
export function createApi(hocuspocus: Hocuspocus, history: HistoryRecorder, options?: ApiOptions): express.Express;
```
Existing tests that call `createApi(hocuspocus, history)` keep working; production passes both.
- `env` adds `INSTANCE_ID`, `INSTANCE_DC`, `WS_HEALTH_PORT` (default `COLLAB_PORT + 1`), `DRAIN_DELAY_MS`, `SHUTDOWN_TIMEOUT_MS`.

- [ ] **Step 1: Write the failing tests**

```ts
// instance.test.ts
it('defaults to not draining and records dependency health', () => {
  const state = createInstanceState({id: 'i-1', dc: 'dc1'});
  expect(state.draining).toBe(false);
  state.dependencies.postgres = {ok: true, checkedAt: 1};
  expect(state.dependencies.postgres?.ok).toBe(true);
  beginDrain(state);
  expect(state.draining).toBe(true);
});

// readiness.test.ts
it('is not ready while draining even when all probes pass', async () => {
  const state = createInstanceState({id: 'i-1', dc: 'dc1'});
  const readiness = createReadiness({
    instance: state,
    postgres: async () => true,
    redis: async () => true,
    migrations: async () => true,
  });
  expect((await readiness.api()).ready).toBe(true);
  beginDrain(state);
  expect((await readiness.api()).ready).toBe(false);
});

it('keeps API readiness true when Redis is down but WebSocket readiness false', async () => {
  const readiness = createReadiness({
    instance: createInstanceState({id: 'i-1', dc: 'dc1'}),
    postgres: async () => true,
    redis: async () => false,
    migrations: async () => true,
  });
  expect((await readiness.api()).ready).toBe(true);
  expect((await readiness.websocket()).ready).toBe(false);
});
```

`ws-health.test.ts` starts the server on port `0`, fetches `/ws/health` and `/ws/ready`, expects `200` and `503` respectively when Redis is false, then closes it.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/instance.test.ts src/readiness.test.ts src/ws-health.test.ts`
Expected: FAIL with module not found / `createInstanceState is not a function`.

- [ ] **Step 3: Implement instance, readiness, and WS health**

`createReadiness.api()` checks `instance.draining`, `postgres`, and `migrations`; it does not require Redis. `createReadiness.websocket()` checks `instance.draining`, `postgres`, `migrations`, and `redis`. Each check catches errors and returns `{ok:false, error}`. A result is ready only when every included check is ok.

`ws-health.ts` exports:
```ts
export function startWsHealthServer(input: {
  port: number;
  readiness: Readiness;
}): Promise<http.Server>;
```
It serves `GET /ws/health` as `200 {"ok":true}` and `GET /ws/ready` as `200`/`503` with the readiness JSON. It returns a server the caller can close.

In `api.ts`, keep `GET /api/health` as liveness only (`SELECT 1` is removed from it) and add `GET /api/ready` returning the readiness result with `200`/`503`; if no readiness object is supplied (legacy tests), `/api/ready` reports ready and `/api/health` stays `{ok:true}`. In `index.ts`, create the readiness object with real probes:
- Postgres: `pool.query('SELECT 1')`;
- migrations: `getMigrationStatus` has no pending/drifted migrations;
- Redis: a function supplied by Task 8; for now pass `async () => false` and leave a `TODO` replaced in Task 8. The WS health server starts after Hocuspocus.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/instance.test.ts src/readiness.test.ts src/ws-health.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/instance.ts packages/server/src/readiness.ts packages/server/src/ws-health.ts packages/server/src/instance.test.ts packages/server/src/readiness.test.ts packages/server/src/ws-health.test.ts packages/server/src/env.ts packages/server/src/api.ts packages/server/src/index.ts
git commit -m "feat: add instance readiness and drain state"
```

---

### Task 2: Migration 0007 for multi-instance correctness

**Files:**
- Create: `migrations/0007_multi_instance.sql`
- Create: `migrations/0007_multi_instance.down.sql`
- Modify: `packages/server/src/migrations.test.ts`

**Interfaces:**
- Produces schema used by Tasks 5, 6, and 10:
  - `documents.state_vector bytea`
  - `documents.state_revision bigint not null default 0`
  - `documents.history_seq bigint not null default 0`
  - `document_versions.version_seq bigint`
  - `document_versions.state_sha256 text`
  - `document_versions.instance_id text`
  - unique `(document_id, version_seq)`
  - partial unique `(document_id, state_sha256) where state_sha256 is not null`

- [ ] **Step 1: Write the failing migration test**

Add to `migrations.test.ts`:
```ts
it('applies 0007 and backfills history sequence order', async () => {
  const harness = await createSchema();
  try {
    await runMigrations({...options(harness), migrationsDir: MIGRATIONS_DIR});
    const columns = await harness.client.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = $1
          AND ((table_name = 'documents' AND column_name IN ('state_vector','state_revision','history_seq'))
            OR (table_name = 'document_versions' AND column_name IN ('version_seq','state_sha256','instance_id')))
        ORDER BY table_name, column_name`,
      [harness.schema],
    );
    expect(columns.rows.map((r) => `${r.table_name}.${r.column_name}`)).toEqual([
      'document_versions.instance_id',
      'document_versions.state_sha256',
      'document_versions.version_seq',
      'documents.history_seq',
      'documents.state_revision',
      'documents.state_vector',
    ]);
  } finally {
    await dropSchema(harness);
  }
});
```

Update the existing "applies from empty" expectation to include `0007_multi_instance.sql` and length 7.

- [ ] **Step 2: Run test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://... npm test -w @lexical-collab/server -- src/migrations.test.ts`
Expected: FAIL because `0007_multi_instance.sql` is missing.

- [ ] **Step 3: Write the migration**

`0007_multi_instance.sql`:
```sql
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS state_vector bytea,
  ADD COLUMN IF NOT EXISTS state_revision bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS history_seq bigint NOT NULL DEFAULT 0;

ALTER TABLE document_versions
  ADD COLUMN IF NOT EXISTS version_seq bigint,
  ADD COLUMN IF NOT EXISTS state_sha256 text,
  ADD COLUMN IF NOT EXISTS instance_id text;

UPDATE document_versions v
   SET version_seq = numbered.seq
  FROM (
    SELECT id,
           row_number() OVER (PARTITION BY document_id ORDER BY created_at ASC, id ASC) AS seq
      FROM document_versions
  ) AS numbered
 WHERE v.id = numbered.id AND v.version_seq IS NULL;

UPDATE documents d
   SET history_seq = COALESCE(
     (SELECT max(v.version_seq) FROM document_versions v WHERE v.document_id = d.id),
     0
   );

ALTER TABLE document_versions ALTER COLUMN version_seq SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_document_seq_idx
  ON document_versions (document_id, version_seq);
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_document_state_sha256_idx
  ON document_versions (document_id, state_sha256)
  WHERE state_sha256 IS NOT NULL;
```

The down migration drops both indexes and all six columns. Do not rewrite existing tables.

- [ ] **Step 4: Run migration tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://... npm test -w @lexical-collab/server -- src/migrations.test.ts`
Expected: PASS, including the new column and sequence assertions.

- [ ] **Step 5: Commit**

```bash
git add migrations/0007_multi_instance.sql migrations/0007_multi_instance.down.sql packages/server/src/migrations.test.ts
git commit -m "feat: add multi-instance schema"
```

---

### Task 3: Configurable pool and Postgres document locks

**Files:**
- Create: `packages/server/src/document-locks.ts`
- Modify: `packages/server/src/db-pool.ts`
- Modify: `packages/server/src/env.ts`
- Test: `packages/server/src/document-locks.test.ts`

**Interfaces:**
- Produces:
```ts
export type DocumentLocks = {
  withTransaction<T>(documentId: string, fn: (client: PoolClient) => Promise<T>): Promise<T>;
  withAgentLock<T>(documentId: string, fn: () => Promise<T>, options?: {timeoutMs?: number}): Promise<T>;
};
export function createDocumentLocks(pool: Pick<Pool, 'connect' | 'query'>): DocumentLocks;
export const documentLocks: DocumentLocks;
```
- `env.DB_POOL_MAX` defaults to `20`; `db-pool.ts` uses it.

- [ ] **Step 1: Write the failing lock tests**

Use a fake client that records SQL and resolves queries:
```ts
it('takes a transaction advisory lock before running the callback', async () => {
  const calls: string[] = [];
  const locks = createDocumentLocks(fakePool({calls}));
  await locks.withTransaction('doc-1', async (client) => {
    calls.push('callback');
    await client.query('SELECT 1');
  });
  expect(calls[0]).toBe('BEGIN');
  expect(calls[1]).toMatch(/pg_advisory_xact_lock/);
  expect(calls).toContain('callback');
  expect(calls.at(-1)).toBe('COMMIT');
});

it('releases the agent lock in finally when the callback throws', async () => {
  const calls: string[] = [];
  const locks = createDocumentLocks(fakePool({calls}));
  await expect(locks.withAgentLock('doc-1', async () => { throw new Error('boom'); }))
    .rejects.toThrow('boom');
  expect(calls.some((sql) => /pg_advisory_unlock/.test(sql))).toBe(true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/document-locks.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement the locks**

`withTransaction`:
1. `client = await pool.connect()`.
2. `BEGIN`.
3. `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` with `document:<id>`.
4. `await fn(client)`.
5. `COMMIT`; on error `ROLLBACK`; always `client.release()`.

`withAgentLock`:
1. `client = await pool.connect()`.
2. Poll `SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked` with `agent:<id>` every 50ms until `timeoutMs` (default 10_000).
3. If not acquired, throw a typed `DocumentLockTimeoutError`.
4. Run `fn()`, then `SELECT pg_advisory_unlock(...)`, always release in `finally`.

Use `hashtextextended(text, bigint)` so the key is 64-bit. Add `DB_POOL_MAX` to `env.ts` and pass it to `new Pool`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/document-locks.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/document-locks.ts packages/server/src/document-locks.test.ts packages/server/src/db-pool.ts packages/server/src/env.ts
git commit -m "feat: add postgres document locks and pool config"
```

---

### Task 4: Pure Yjs state comparison, merge, and hashing

**Files:**
- Create: `packages/server/src/document-state.ts`
- Test: `packages/server/src/document-state.test.ts`

**Interfaces:**
- Produces:
```ts
export type StateRelation = 'equal' | 'stored-dominates' | 'incoming-dominates' | 'concurrent';
export function stateVectorOf(state: Uint8Array): Uint8Array;
export function compareStates(stored: Uint8Array, incoming: Uint8Array): StateRelation;
export function mergeStates(stored: Uint8Array, incoming: Uint8Array): Uint8Array;
export function hashState(state: Uint8Array): string;
```

- [ ] **Step 1: Write the failing tests**

```ts
function docWith(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

it('detects incoming dominance and equal states', () => {
  const base = docWith('a');
  const next = docWith('ab');
  expect(compareStates(base, next)).toBe('incoming-dominates');
  expect(compareStates(next, base)).toBe('stored-dominates');
  expect(compareStates(base, base)).toBe('equal');
});

it('merges concurrent states so both texts survive', () => {
  const a = new Y.Doc();
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  a.getText('t').insert(0, 'A');
  b.getText('t').insert(0, 'B');
  const merged = mergeStates(Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b));
  const doc = new Y.Doc();
  Y.applyUpdate(doc, merged);
  expect(doc.getText('t').toString()).toContain('A');
  expect(doc.getText('t').toString()).toContain('B');
});

it('hashes the same state deterministically', () => {
  const state = docWith('same');
  expect(hashState(state)).toBe(hashState(state));
  expect(hashState(state)).toMatch(/^[a-f0-9]{64}$/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/document-state.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement the pure helpers**

Decode both state vectors with `Y.decodeStateVector`. A dominates B when every client clock in B is `<=` the same client clock in A and at least one is greater; equal when all clocks match; otherwise concurrent. `mergeStates` uses `Y.mergeUpdates([stored, incoming])`. `hashState` uses `createHash('sha256').update(state).digest('hex')`. `stateVectorOf` uses `Y.encodeStateVector` on a temporary doc that applies the state.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/document-state.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/document-state.ts packages/server/src/document-state.test.ts
git commit -m "feat: compare and merge yjs document states"
```

---

### Task 5: Transactional document revision store

**Files:**
- Create: `packages/server/src/document-store.ts`
- Create: `packages/server/src/document-persistence.ts`
- Modify: `packages/server/src/db.ts` (delegate `getDocumentState` / `updateDocumentState` to `document-store.ts`; no import cycle)
- Test: `packages/server/src/document-persistence.test.ts`
- Test: `packages/server/src/document-persistence.integration.test.ts`

**Interfaces:**
- Consumes: `documentLocks.withTransaction`, `document-state.ts`, `document-store.ts`, existing crypto helpers.
- Produces in `document-store.ts`:
```ts
export async function readStoredState(
  documentId: string,
  client: Pick<PoolClient, 'query'>,
): Promise<Uint8Array | null>;
export async function writeStoredState(input: {
  documentId: string;
  state: Uint8Array;
  instanceId: string;
  client: Pick<PoolClient, 'query'>;
}): Promise<void>;
```
- Produces:
```ts
export type StoreRevisionInput = {
  documentId: string;
  state: Uint8Array;
  instanceId: string;
  history?: {actor: Actor; actors: Actor[]; summary: string};
};
export type StoredRevision = {
  state: Uint8Array;
  stateSha256: string;
  changed: boolean;
  historyVersionId: number | null;
};
export type DocumentPersistence = {
  storeRevision(input: StoreRevisionInput): Promise<StoredRevision>;
};
export type PersistenceDeps = {
  locks: DocumentLocks;
  readState(input: {documentId: string; client: PoolClient}): Promise<Uint8Array | null>;
  writeState(input: {
    documentId: string;
    state: Uint8Array;
    instanceId: string;
    client: PoolClient;
  }): Promise<void>;
  appendHistory(input: {
    documentId: string;
    state: Uint8Array;
    stateSha256: string;
    instanceId: string;
    actor: Actor;
    actors: Actor[];
    summary: string;
    client: PoolClient;
  }): Promise<number | null>;
  now?: () => Date;
};
export function createDocumentPersistence(deps: PersistenceDeps): DocumentPersistence;
export const documentPersistence: DocumentPersistence;
export async function storeDocumentRevision(input: StoreRevisionInput): Promise<StoredRevision>;
```

- [ ] **Step 1: Write the failing unit tests**

```ts
it('skips a stale incoming state when the stored vector dominates', async () => {
  const stored = docWith('newer');
  const incoming = docWith('old');
  const persistence = createDocumentPersistence(fakeDeps({storedState: stored}));
  const result = await persistence.storeRevision({
    documentId: 'doc-1', state: incoming, instanceId: 'i-1',
  });
  expect(result.changed).toBe(false);
  expect(result.state).toEqual(stored);
});

it('merges concurrent states and writes one history row', async () => {
  const persistence = createDocumentPersistence(fakeDeps({
    storedState: stateA,
    appendHistory: vi.fn(async () => 7),
  }));
  const result = await persistence.storeRevision({
    documentId: 'doc-1', state: stateB, instanceId: 'i-1', history: historyInput,
  });
  expect(result.changed).toBe(true);
  expect(result.historyVersionId).toBe(7);
  expect(result.stateSha256).toMatch(/^[a-f0-9]{64}$/);
});
```

`fakeDeps` is a test-local helper returning the `PersistenceDeps` shape with in-memory functions and a fake `DocumentLocks` that runs the callback immediately.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/document-persistence.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `storeDocumentRevision`**

Inside `deps.locks.withTransaction(documentId)`:
1. Read the current row with `deps.readState({documentId, client})`; if null, use the incoming state.
2. Compare with `compareStates`. If `stored-dominates`, return the stored state, its hash, `changed:false`, `historyVersionId:null`. If `equal`, return `changed:false` and skip duplicate history unless `history` is supplied with a state hash not yet present; the append helper dedupes.
3. For `incoming-dominates`, use incoming; for `concurrent`, use `mergeStates`.
4. `deps.writeState({documentId, state, instanceId, client})` encrypts and updates `documents` with `state_vector`, `state_revision = state_revision + 1`, encryption fields, and `updated_at`.
5. If `history` is supplied, call `deps.appendHistory(...)`; it checks the `state_sha256` unique index, increments `documents.history_seq`, and inserts the version.
6. Return the resulting plaintext state and hash.

The production singleton wires `readState`/`writeState` to `document-store.ts` and `appendHistory` to `history-db.ts`. `db.ts` delegates its existing `getDocumentState`/`updateDocumentState` exports to `document-store.ts`; `document-persistence.ts` must not import `db.ts`, which avoids the cycle. Tests use `fakeDeps`; the Postgres integration test uses the singleton.

`db.ts`'s `updateDocumentState(id, state)` delegates to `storeDocumentRevision({documentId:id, state, instanceId: getInstanceState().id})` and ignores the result. Keep the delete/no-op race semantics (deleted row -> no-op, not an insert). Move the encryption/decryption SQL into `document-store.ts`; keep `db.ts`'s public signatures unchanged so existing callers and tests do not need rewrites.

- [ ] **Step 4: Add the Postgres integration test**

When `TEST_DATABASE_URL` is set, create a document, store a base state, then concurrently call `storeDocumentRevision` from two separate clients with divergent states. Assert the final stored state contains both texts, `state_revision` is 2, and `document_versions` has one row with a non-null `version_seq` and matching `state_sha256`.

Run: `TEST_DATABASE_URL=postgres://... npm test -w @lexical-collab/server -- src/document-persistence.integration.test.ts`
Expected: PASS.

- [ ] **Step 5: Run all persistence tests**

Run: `npm test -w @lexical-collab/server -- src/document-persistence.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/server/src/document-store.ts packages/server/src/document-persistence.ts packages/server/src/document-persistence.test.ts packages/server/src/document-persistence.integration.test.ts packages/server/src/db.ts
git commit -m "feat: store document revisions under postgres locks"
```

---

### Task 6: History ordering, dedupe, origin filtering, and post-merge state

**Files:**
- Modify: `packages/server/src/history-db.ts`
- Modify: `packages/server/src/history.ts`
- Test: `packages/server/src/history.test.ts`
- Test: `packages/server/src/history-db.test.ts`

**Interfaces:**
- Consumes: `storeDocumentRevision` from Task 5, `stateSha256` and `versionSeq` from Task 2.
- Produces:
```ts
export type VersionMetadata = {
  versionSeq: number;
  stateSha256: string;
  instanceId: string;
};
export async function insertVersionAt(
  documentId: string,
  actor: Actor,
  actors: Actor[],
  summary: string,
  state: Uint8Array,
  createdAt: Date,
  metadata?: Partial<VersionMetadata>,
  client?: PoolClient,
): Promise<number | null>;
```
- `listVersions`, `getVersion`, and `getLatestVersion` order by `version_seq DESC, id DESC`; `getLatestVersionState` uses the same order.

- [ ] **Step 1: Write the failing tests**

```ts
it('ignores redis-origin changes', () => {
  const recorder = new HistoryRecorder({storeRevision: vi.fn()});
  recorder.record(payload({transactionOrigin: {source: 'redis'}}));
  expect(recorder.pendingCountForTests()).toBe(0);
});

it('records the merged persisted state returned by the store', async () => {
  const storeRevision = vi.fn(async () => ({
    state: mergedState,
    stateSha256: 'hash-1',
    changed: true,
    historyVersionId: 7,
  }));
  const recorder = new HistoryRecorder({storeRevision});
  recorder.record(localPayload(localState));
  await recorder.flush('doc-1');
  expect(storeRevision).toHaveBeenCalledWith(expect.objectContaining({
    state: mergedState,
    history: expect.objectContaining({summary: expect.any(String)}),
  }));
});
```

Also test that duplicate `state_sha256` is skipped by the DB layer and that `listVersions` orders by `version_seq` even when `created_at` is skewed.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/history.test.ts src/history-db.test.ts`
Expected: FAIL because `HistoryRecorder` has no injected store and no Redis-origin filter.

- [ ] **Step 3: Implement the history changes**

`HistoryRecorder.record` returns early when `payload.transactionOrigin` is a transaction origin with `source === 'redis'`. The pending entry stores the local snapshot and actors as before, but `flush` calls the injected `storeRevision` with that state plus history metadata. The store returns the merged persisted state; the recorder uses that state for the summary and version insert. Keep the 1.5s/5s window.

`insertVersionAt` accepts optional metadata and client. When `versionSeq` is absent (FlowDoc import path), allocate it under the document lock / import transaction by incrementing `documents.history_seq`. When `stateSha256` is absent, compute it. The insert uses `ON CONFLICT (document_id, state_sha256) DO NOTHING` on the partial index and returns the new id or null.

Update all `ORDER BY created_at` in history reads to `ORDER BY version_seq DESC, id DESC`. Keep `created_at` for display.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/history.test.ts src/history-db.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/history.ts packages/server/src/history-db.ts packages/server/src/history.test.ts packages/server/src/history-db.test.ts
git commit -m "feat: record post-merge history with stable ordering"
```

---

### Task 7: Postgres agent lock and current-base check for every mutating path

**Files:**
- Modify: `packages/server/src/markdown.ts`
- Modify: `packages/server/src/locks.ts` (keep the old export only if still used; otherwise remove)
- Modify: `packages/server/src/api.ts` (restore path if not already through `markdown.ts`)
- Test: `packages/server/src/markdown.test.ts`
- Test: `packages/server/src/markdown-lock.test.ts`

**Interfaces:**
- Consumes: `documentLocks.withAgentLock`, `DocumentLockTimeoutError`.
- Produces:
```ts
export async function assertDocumentBaseCurrent(input: {
  documentId: string;
  document: Y.Doc;
}): Promise<void>;
```
All `withDocumentLock` call sites in `markdown.ts` use `withAgentDocumentLock`; `restoreDocumentFromJSON` goes through the same path.

- [ ] **Step 1: Write the failing tests**

```ts
vi.mock('./document-locks.js', () => ({
  withAgentDocumentLock: vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn()),
  DocumentLockTimeoutError: class extends Error {},
}));

it('runs the write inside the postgres agent lock', async () => {
  const hocuspocus = fakeHocuspocusWithEmptyDoc();
  await insertMarkdown(hocuspocus, 'doc-1', '# hello', getDevUser(), false);
  expect(withAgentDocumentLock).toHaveBeenCalledWith('doc-1', expect.any(Function));
});

it('returns a retryable error when the live document is older than the stored state', async () => {
  const local = new Y.Doc();
  local.getText('t').insert(0, 'old');
  await expect(assertDocumentBaseCurrent({documentId: 'doc-1', document: local}))
    .rejects.toMatchObject({status: 503, code: 'DocumentSyncPending'});
});
```

`fakeHocuspocusWithEmptyDoc` is a test-local helper returning `openDirectConnection` with a fresh `Y.Doc` and a `transact` that calls the callback.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/markdown.test.ts src/markdown-lock.test.ts`
Expected: FAIL because the write does not take the Postgres lock or check the base.

- [ ] **Step 3: Implement the lock and base check**

Replace the `withDocumentLock` import and every call in `markdown.ts` with `withAgentDocumentLock` from `document-locks.ts`. After `openDirectConnection` succeeds, verify the local room has finished initial sync and its state vector is not older than the latest stored state; if it cannot, disconnect and throw `new HttpError(503, 'Document is syncing; retry', 'DocumentSyncPending')`.

Keep the old in-process `withDocumentLock` only for non-cross-instance local serialization; all public write entry points must use the Postgres lock. Ensure `restoreDocumentFromJSON` is called inside the same lock (it is in `markdown.ts`; do not add a second lock around the API call).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/markdown.test.ts src/markdown-lock.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/markdown.ts packages/server/src/locks.ts packages/server/src/api.ts packages/server/src/markdown.test.ts packages/server/src/markdown-lock.test.ts
git commit -m "feat: serialize agent writes with postgres locks"
```

---

### Task 8: Redis extension wiring and remote-origin filtering

**Files:**
- Modify: `packages/server/package.json`
- Modify: `packages/server/src/env.ts`
- Create: `packages/server/src/redis-extension.ts`
- Modify: `packages/server/src/collab.ts`
- Test: `packages/server/src/redis-extension.test.ts`
- Test: `packages/server/src/collab-config.test.ts`

**Interfaces:**
- Produces:
```ts
export type RedisExtensionConfig = {
  identifier: string;
  awaitInitialSyncTimeout: number;
  redis?: RedisClient;
  host?: string;
  port?: number;
  options?: RedisOptions;
};
export function createRedisExtension(config: RedisExtensionConfig): Redis;
export function shouldRecordHistory(origin: unknown): boolean;
```
- `env` adds `REDIS_URL`, `REDIS_SENTINELS`, `REDIS_NAME`, `REDIS_TLS_*`, `REDIS_PREFIX`, `REDIS_AWAIT_INITIAL_SYNC_MS`.

- [ ] **Step 1: Write the failing tests**

```ts
it('disables the redis Redlock and uses the instance identifier', () => {
  const extension = createRedisExtensionForTest({
    identifier: 'instance-1',
    awaitInitialSyncTimeout: 2000,
    host: 'redis',
    port: 6379,
  });
  expect((extension as any).configuration.identifier).toBe('instance-1');
  expect((extension as any).configuration.lockTimeout).toBe(0);
  expect((extension as any).configuration.awaitInitialSyncTimeout).toBe(2000);
});

it('does not record history for redis-origin updates', () => {
  expect(shouldRecordHistory({source: 'redis'})).toBe(false);
  expect(shouldRecordHistory({source: 'local'})).toBe(true);
  expect(shouldRecordHistory(undefined)).toBe(true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/redis-extension.test.ts src/collab-config.test.ts`
Expected: FAIL with module not found / package missing.

- [ ] **Step 3: Implement the Redis extension and wire Hocuspocus**

Add `@hocuspocus/extension-redis@4.9.0` and `ioredis@^5.6.1` to `packages/server/package.json`.

`redis-extension.ts` builds either:
- a Sentinel `ioredis` client from `REDIS_SENTINELS` + `REDIS_NAME` and passes it as `redis`;
- or a host/port client from `REDIS_URL`.

Always set `lockTimeout: 0`, `identifier: instanceId`, `prefix: REDIS_PREFIX`, and `awaitInitialSyncTimeout`. Export a pure `buildRedisConfig(env)` for tests.

In `collab.ts`:
- set `name: instanceId` on the Hocuspocus `Server`;
- add `createRedisExtension(...)` to `extensions` before the `Database` extension;
- in `onChange`, `if (!shouldRecordHistory(payload.transactionOrigin)) return; history.record(payload);`
- keep `Database` for `fetch`/`store`; `store` delegates to `storeDocumentRevision` from Task 5.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/redis-extension.test.ts src/collab-config.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/package.json packages/server/src/env.ts packages/server/src/redis-extension.ts packages/server/src/collab.ts packages/server/src/redis-extension.test.ts packages/server/src/collab-config.test.ts package-lock.json
git commit -m "feat: fan out collaboration through redis"
```

---

### Task 9: Redis subscription heartbeat fence

**Files:**
- Create: `packages/server/src/redis-health.ts`
- Modify: `packages/server/src/index.ts` (wire fence to readiness and socket close)
- Test: `packages/server/src/redis-health.test.ts`

**Interfaces:**
- Produces:
```ts
export type RedisHealth = {
  start(): void;
  stop(): Promise<void>;
  isHealthy(): boolean;
};
export function createRedisHeartbeat(input: {
  instanceId: string;
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string, handler: (payload: string) => void): Promise<void>;
  intervalMs: number;
  misses: number;
  onUnhealthy(): void;
}): RedisHealth;
```

- [ ] **Step 1: Write the failing tests**

```ts
it('trips unhealthy after the configured number of missed heartbeats', async () => {
  vi.useFakeTimers();
  let handler: ((payload: string) => void) | undefined;
  const onUnhealthy = vi.fn();
  const health = createRedisHeartbeat({
    instanceId: 'i-1',
    publish: vi.fn(async () => undefined),
    subscribe: vi.fn(async (_channel, h) => { handler = h; }),
    intervalMs: 2000,
    misses: 3,
    onUnhealthy,
  });
  health.start();
  await vi.advanceTimersByTimeAsync(6000);
  expect(health.isHealthy()).toBe(false);
  expect(onUnhealthy).toHaveBeenCalledTimes(1);
  handler?.('i-1');
  expect(health.isHealthy()).toBe(true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/redis-health.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement the heartbeat**

Publish `instanceId` on `hocuspocus:health:<instanceId>` every `intervalMs`. Subscribe to the same channel; any message resets the miss counter and marks healthy. When misses reach the threshold, mark unhealthy and call `onUnhealthy`. `stop()` clears the timer and unsubscribes. In `index.ts`, `onUnhealthy` sets the instance Redis dependency false, closes collaboration connections with `1013`, and logs. On recovery set it true.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -w @lexical-collab/server -- src/redis-health.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/redis-health.ts packages/server/src/redis-health.test.ts packages/server/src/index.ts
git commit -m "feat: fence stale redis subscriptions"
```

---

### Task 10: Document lifecycle notifications, DEK invalidation, and room eviction

**Files:**
- Create: `packages/server/src/document-events.ts`
- Modify: `packages/server/src/db.ts` (`deleteDocumentRecord`, key-rotation path)
- Modify: `packages/server/src/index.ts` (start listener)
- Test: `packages/server/src/document-events.test.ts`
- Test: `packages/server/src/db-lifecycle.test.ts`

**Interfaces:**
- Produces:
```ts
export type DocumentLifecycleEvent = {documentId: string; kind: 'deleted' | 'key-rotated'};
export async function publishDocumentLifecycleEvent(
  client: Pick<PoolClient, 'query'>,
  event: DocumentLifecycleEvent,
): Promise<void>;
export function createDocumentEventBridge(input: {
  listen(handler: (payload: string) => void): Promise<{stop(): Promise<void>}>;
  onEvent(event: DocumentLifecycleEvent): void;
}): {start(): Promise<void>; stop(): Promise<void>};
export async function startDocumentEventBridge(input: {
  connectionString: string;
  onEvent(event: DocumentLifecycleEvent): void;
}): Promise<{stop(): Promise<void>}>;
```
- `deleteDocumentRecord(id: string, client?: PoolClient)` keeps its existing one-argument behaviour and publishes after commit when it owns the transaction.
```

- [ ] **Step 1: Write the failing tests**

```ts
it('clears the key cache and closes the room on a delete event', async () => {
  const closeConnections = vi.fn();
  const clear = vi.spyOn(crypto, 'clearDocumentKeyCache');
  const bridge = createDocumentEventBridge({
    listen: async (handler) => {
      handler('{"documentId":"doc-1","kind":"deleted"}');
      return {stop: async () => undefined};
    },
    onEvent: (event) => {
      clear(event.documentId);
      closeConnections(event.documentId);
    },
  });
  await bridge.start();
  expect(clear).toHaveBeenCalledWith('doc-1');
  expect(closeConnections).toHaveBeenCalledWith('doc-1');
  await bridge.stop();
});

it('publishes after the delete transaction commits', async () => {
  const calls: string[] = [];
  await deleteDocumentRecord('doc-1', fakeClient({calls}));
  expect(calls.indexOf('COMMIT')).toBeLessThan(calls.findIndex((c) => c.includes('pg_notify')));
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/document-events.test.ts src/db-lifecycle.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement the bridge and notifications**

`publishDocumentLifecycleEvent` runs `SELECT pg_notify('document_lifecycle', $1::text)` with JSON. `deleteDocumentRecord` wraps its delete in a transaction, takes the document advisory lock, deletes, commits, then publishes. Add the same publish call to the key-rotation/crypto-shred path (if no rotation function exists, add the call to the operation that nulls wrapped keys).

`startDocumentEventBridge` opens a dedicated `pg` client, `LISTEN document_lifecycle`, parses each notification, calls `clearDocumentKeyCache(documentId)` and `hocuspocus.closeConnections(documentId)`, and reconnects with backoff. On reconnect it clears the whole cache and logs a warning (missed notifications are possible).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/document-events.test.ts src/db-lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/document-events.ts packages/server/src/document-events.test.ts packages/server/src/db-lifecycle.test.ts packages/server/src/db.ts packages/server/src/index.ts
git commit -m "feat: evict live rooms on delete and key rotation"
```

---

### Task 11: API write gating during dependency outages

**Files:**
- Modify: `packages/server/src/api.ts`
- Test: `packages/server/src/api-ready.test.ts`

**Interfaces:**
- Consumes: `Readiness` and `Instance` from Task 1.
- Produces: a `requireCollaborationReady` middleware that returns `503` with code `CollaborationUnavailable` when the WebSocket readiness is false; applied to every route that calls `hocuspocus` (Markdown export/import, block list/read/write, restore).

- [ ] **Step 1: Write the failing test**

```ts
it('rejects a markdown write with 503 when redis is unavailable', async () => {
  const app = createTestApp({
    readiness: {
      websocket: async () => ({ready: false, checks: {}}),
      api: async () => ({ready: true, checks: {}}),
    },
  });
  const response = await request(app).post('/api/documents/doc-1/markdown').send({markdown: '# x'});
  expect(response.status).toBe(503);
  expect(response.body.code).toBe('CollaborationUnavailable');
});

it('still serves read-only document metadata while redis is down', async () => {
  const response = await request(app).get('/api/documents/doc-1');
  expect(response.status).not.toBe(503);
});
```

`createTestApp` is a test-local helper that calls `createApi` with the fake Hocuspocus/history seam already used by `api-auth-http.test.ts` and injects the readiness object.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/api-ready.test.ts`
Expected: FAIL because the route is served.

- [ ] **Step 3: Implement the middleware**

Add `requireCollaborationReady(readiness)` and mount it only on Hocuspocus-backed routes. It calls `readiness.websocket()`; on `ready:false` it throws `new HttpError(503, 'Collaboration is temporarily unavailable', 'CollaborationUnavailable')`. It must not gate list/get document metadata, comments, history list, or export-only snapshot paths that do not need a live room.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -w @lexical-collab/server -- src/api-ready.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/api.ts packages/server/src/api-ready.test.ts
git commit -m "feat: gate hocuspocus writes on collaboration readiness"
```

---

### Task 12: Graceful drain and shutdown

**Files:**
- Create: `packages/server/src/shutdown.ts`
- Modify: `packages/server/src/index.ts`
- Test: `packages/server/src/shutdown.test.ts`

**Interfaces:**
- Produces:
```ts
export type ShutdownDeps = {
  instance: InstanceState;
  httpServer: {close(cb: () => void): void};
  wsHealthServer: {close(cb: () => void): void};
  hocuspocus: {
    flushPendingStores(): void;
    closeConnections(): void;
    destroy(): Promise<void>;
  };
  history: {flushAll(): Promise<void>};
  pool: {end(): Promise<void>};
  delayMs: number;
  timeoutMs: number;
  exit(code: number): void;
};
export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void>;
```

- [ ] **Step 1: Write the failing test**

```ts
it('drains, flushes, closes, and exits in order', async () => {
  const order: string[] = [];
  const shutdown = createShutdown(fakeDeps({order}));
  await shutdown('SIGTERM');
  expect(order).toEqual(['drain', 'delay', 'http-close', 'ws-health-close', 'flush-stores', 'close-connections', 'destroy', 'flush-history', 'pool-end', 'exit']);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -w @lexical-collab/server -- src/shutdown.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement the shutdown**

Set `draining` first. Await `delayMs` with `setTimeout`. Close the API and WS health listeners, then `hocuspocus.flushPendingStores()`, `closeConnections()`, `destroy()`, `history.flushAll()`, `pool.end()`, `exit(0)`. Guard against re-entry. If `timeoutMs` elapses, log and `exit(1)`. Use `.unref()` where appropriate so tests do not hang. Wire `SIGTERM`/`SIGINT` in `index.ts`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -w @lexical-collab/server -- src/shutdown.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/shutdown.ts packages/server/src/shutdown.test.ts packages/server/src/index.ts
git commit -m "feat: drain and flush before shutdown"
```

---

### Task 13: Metrics, request identity, and connection caps

**Files:**
- Modify: `packages/server/package.json`
- Create: `packages/server/src/metrics.ts`
- Create: `packages/server/src/rate-limit.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/collab.ts`
- Modify: `packages/server/src/index.ts`
- Test: `packages/server/src/metrics.test.ts`
- Test: `packages/server/src/rate-limit.test.ts`

**Interfaces:**
- Produces:
```ts
export const metrics: {
  registry: Registry;
  wsConnections: Gauge;
  roomsLoaded: Gauge;
  redisPublishSeconds: Histogram;
  storeSeconds: Histogram;
  storeLockWaitSeconds: Histogram;
  historyFlushSeconds: Histogram;
  httpRequestSeconds: Histogram;
};
export function metricsHandler(req: Request, res: Response): void;
export function createTokenBucket(input: {capacity: number; refillPerSecond: number; now?: () => number}): {
  take(key: string): boolean;
};
```

- [ ] **Step 1: Write the failing tests**

```ts
it('exposes the documented metric names', async () => {
  const response = await request(app).get('/metrics');
  expect(response.text).toContain('flowdoc_ws_connections');
  expect(response.text).toContain('flowdoc_document_store_seconds');
});

it('limits bursts and refills over time', () => {
  let now = 0;
  const bucket = createTokenBucket({capacity: 2, refillPerSecond: 1, now: () => now});
  expect(bucket.take('a')).toBe(true);
  expect(bucket.take('a')).toBe(true);
  expect(bucket.take('a')).toBe(false);
  now = 1000;
  expect(bucket.take('a')).toBe(true);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/metrics.test.ts src/rate-limit.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement metrics, request identity, and caps**

Add `prom-client` to the server package. Create a registry with gauges/counters/histograms named `flowdoc_*`. Serve `/metrics` (no auth on the private network; document that the ingress must not expose it publicly). Add `X-Request-Id` echo/generation and include `instanceId` in logs and metric labels where bounded.

Instrument `storeDocumentRevision` (store duration, lock wait), history flush, Redis publishes, and HTTP request duration. Add `MAX_WS_CONNECTIONS`; in Hocuspocus `onConnect`, if `hocuspocus.getConnectionsCount() >= max`, throw an error so the connection is rejected. Add an in-memory per-instance token bucket middleware for auth failures and expensive endpoints; the ingress remains the primary distributed limiter.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/metrics.test.ts src/rate-limit.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/package.json packages/server/src/metrics.ts packages/server/src/rate-limit.ts packages/server/src/metrics.test.ts packages/server/src/rate-limit.test.ts packages/server/src/api.ts packages/server/src/collab.ts packages/server/src/index.ts package-lock.json
git commit -m "feat: add metrics, request ids, and connection limits"
```

---

### Task 14: Deployment artifacts for VMs and Nomad

**Files:**
- Modify: `Dockerfile`
- Create: `docker-compose.multi.yml`
- Create: `docker-compose.ha.yml`
- Create: `deploy/haproxy/haproxy.cfg`
- Create: `deploy/redis/acl.txt`
- Create: `deploy/postgres/roles.sql`
- Create: `deploy/nomad/flowdoc-api.nomad.hcl`
- Create: `deploy/nomad/flowdoc-migrate.nomad.hcl`
- Create: `deploy/vm/README.md`
- Test: `deploy/validate.sh`

**Interfaces:**
- Produces deployment procedures used by Tasks 15-18. The API job exposes `/api/ready` and the WS health port exposes `/ws/ready`; HAProxy has no `stick`/cookie directive.

- [ ] **Step 1: Write the failing validation script**

`deploy/validate.sh`:
```bash
#!/usr/bin/env bash
set -euo pipefail
docker compose -f docker-compose.multi.yml config >/dev/null
docker compose -f docker-compose.ha.yml config >/dev/null
docker build -t flowdoc-multi-validate . >/dev/null
! grep -RniE 'stick|cookie' deploy/haproxy/haproxy.cfg
grep -q '/api/ready' deploy/haproxy/haproxy.cfg
grep -q '/ws/ready' deploy/haproxy/haproxy.cfg
if command -v nomad >/dev/null; then
  nomad job validate deploy/nomad/flowdoc-api.nomad.hcl
  nomad job validate deploy/nomad/flowdoc-migrate.nomad.hcl
fi
```

- [ ] **Step 2: Run it to verify it fails**

Run: `bash deploy/validate.sh`
Expected: FAIL because the files do not exist.

- [ ] **Step 3: Write the artifacts**

- `Dockerfile`: keep the multi-stage build; create a non-root `node` user (the official image already has one), `chown` the app dir if needed, `USER node`, add a healthcheck using `wget -qO- http://127.0.0.1:3000/api/health`, and keep `EXPOSE 3000 1234 1235`.
- `docker-compose.multi.yml`: Postgres, Redis, three server instances (`server-1`, `server-2`, `server-3`), each with the same `REDIS_URL`, `AUTH_MODE=dev`, distinct `INSTANCE_ID`, and port triples `(API, WS, WS health)`: `3001/1234/1235`, `3002/1236/1237`, `3003/1238/1239`; a shared network. Do not add HAProxy to the test stack; the e2e harness hits instances directly.
- `docker-compose.ha.yml`: the HA profile used by chaos tests — Patroni with etcd (or an equivalent Postgres primary/standby) and Redis primary + replica + three Sentinels. If the local Docker environment cannot run Patroni reliably, the chaos script must accept `BASE_URLS`, `DATABASE_URL`, and `REDIS_SENTINELS` so the same assertions run against the staging cluster; the proof document records which environment was used.
- `deploy/haproxy/haproxy.cfg`: TCP/HTTP frontends for API and WS; `balance roundrobin`; no `stick` or cookie; `option httpchk GET /api/ready` for API and `GET /ws/ready` for WS; WebSocket upgrade headers; timeouts > heartbeat; TLS termination with the on-prem certificate chain.
- `deploy/redis/acl.txt`: an application user limited to `+subscribe +psubscribe +publish +pubsub +ping +quit` on `hocuspocus:*`/`hocuspocus#*`; no keyspace or admin commands.
- `deploy/postgres/roles.sql`: runtime role with DML only on the application tables and no DDL; a separate migration role; TLS-required connection settings.
- Nomad jobs: API group with `count`, `spread`, `update { max_parallel = 1 }`, `kill_timeout = "90s"`, service checks on `/api/ready` and `/ws/ready`, template stanzas for OpenBao-issued secrets, and a migration batch job that runs before the API deploy. The API job uses the runtime DB role; the migration job uses the migration role.
- `deploy/vm/README.md`: the stop-the-world first cutover, three-VM layout, migration command, and the rule that v1 and v2 never serve together.

- [ ] **Step 4: Run validation to verify it passes**

Run: `bash deploy/validate.sh`
Expected: PASS; `docker compose config` and `docker build` succeed; no `stick`/`cookie` in HAProxy; both health paths present.

- [ ] **Step 5: Commit**

```bash
git add Dockerfile docker-compose.multi.yml docker-compose.ha.yml deploy/
git commit -m "chore: add multi-instance deployment artifacts"
```

---

### Task 15: Multi-instance functional harness

**Files:**
- Create: `scripts/multi-instance-e2e.mjs`
- Modify: `package.json` (`test:multi`)
- Test: the script itself

**Interfaces:**
- Consumes: `docker-compose.multi.yml`, three server URLs, the existing dev-token API (or JWT test issuer).
- Produces: a repeatable command that starts three instances, runs the functional matrix, and tears down.

- [ ] **Step 1: Write the harness**

The script must:
1. `docker compose -f docker-compose.multi.yml up -d --wait`.
2. Wait for `/api/ready` on all three instances.
3. Create a document through `server-1`, get a token, and connect client A to `server-1` and client B to `server-2` using `@hocuspocus/provider`.
4. Assert B receives A's edit and vice versa; assert awareness includes both.
5. Disconnect A, reconnect to `server-3`, and assert the edit is present.
6. Open a room on `server-1`, edit, then load the same document on `server-2` and assert the unsaved edit arrives before B serves.
7. Delete the document while a room is open on `server-2`; assert the socket closes and a new connection is rejected.
8. Read history and assert one version for the coalesced edits and `version_seq` ordering.
9. `docker compose ... down -v`.

Add `"test:multi": "node scripts/multi-instance-e2e.mjs"` to the root `package.json`.

- [ ] **Step 2: Run it to verify it fails**

Run: `npm run test:multi`
Expected: FAIL before the script/stack exists.

- [ ] **Step 3: Implement the harness and any missing test helpers**

Use `fetch` for the API and `@hocuspocus/provider` for WebSocket clients. Poll `/api/ready` with a 30s timeout. Use unique titles/keys per run. Fail with a clear message and dump `docker compose logs` on assertion failure. Always tear down in `finally`.

- [ ] **Step 4: Run it to verify it passes**

Run: `npm run test:multi`
Expected: PASS with lines for sync, reconnect, initial peer sync, lifecycle eviction, and history ordering.

- [ ] **Step 5: Commit**

```bash
git add scripts/multi-instance-e2e.mjs package.json
git commit -m "test: prove multi-instance collaboration"
```

---

### Task 16: Failure-injection and load harness

**Files:**
- Create: `scripts/chaos-multi-instance.mjs`
- Create: `scripts/load-collab.mjs`
- Modify: `package.json` (`test:chaos`, `test:load`)
- Create: `docs/superpowers/reviews/2026-12-06-multi-instance-proof.md`

**Interfaces:**
- Consumes: the stack from Task 15.
- Produces: repeatable failure and load evidence. The proof document records command, date, environment, and result.

- [ ] **Step 1: Write the failing harness**

`chaos-multi-instance.mjs` supports modes:
- `kill-instance`: `docker kill server-2`; assert clients reconnect to another instance and content survives.
- `drain`: send `SIGTERM` to `server-2`; assert `/api/ready` flips before the socket closes and no edit is lost.
- `redis-blackhole`: use `docker pause redis` or `iptables` to stop delivery while the process is alive; assert `/ws/ready` fails within 8s and sockets close `1013`.
- `redis-failover`: stop the Redis primary, wait for Sentinel promotion, assert readiness recovers and documents resync.
- `postgres-failover`: stop the Postgres primary, wait for promotion, assert writes fail closed then recover and history is not duplicated.
- `partition`: block traffic between DC containers (or simulate with `tc`/`iptables`); assert minority becomes unready and no two primaries accept writes.
- `openbao-down`: stop OpenBao; assert cached DEKs serve until TTL, then document/asset operations fail closed with no plaintext fallback.
- `s3-down`: stop object storage; assert document text editing continues while asset reads/writes fail with clear errors.

`load-collab.mjs` connects 500 Hocuspocus clients across the three instances, with 50 in one document, ramps over 60s, runs for 2 minutes, and records p95/p99 propagation, connection errors, memory, and CPU. Print a JSON report and exit non-zero if the SLOs in the spec are missed.

Add `"test:chaos": "node scripts/chaos-multi-instance.mjs"` and `"test:load": "node scripts/load-collab.mjs"`.

- [ ] **Step 2: Run them to verify they fail**

Run: `npm run test:chaos -- kill-instance` and `npm run test:load`
Expected: FAIL before implementation.

- [ ] **Step 3: Implement the harnesses**

Use Docker CLI via `child_process.spawn` and the APIs from Task 15. For blackhole, prefer `docker pause` (simple) and document the `iptables` variant for a true blackhole. For partition, use two Docker networks and `docker network disconnect`/`connect`, or `tc` if available. HA modes use `docker-compose.ha.yml` by default and fall back to the `BASE_URLS`/`DATABASE_URL`/`REDIS_SENTINELS` staging endpoints when the local HA stack is unavailable. Always restore the stack in `finally`.

The load script must use one Y.Doc per client, random block edits, and a hot document where all 50 clients edit different paragraphs. Drive clients from a small pool of `worker_threads` or child processes so the load generator itself is not the bottleneck. Record the timestamps at send and receive; compute p95/p99. Read container stats with `docker stats --no-stream --format json`.

- [ ] **Step 4: Run the failure modes and record evidence**

Run:
```bash
npm run test:chaos -- kill-instance
npm run test:chaos -- drain
npm run test:chaos -- redis-blackhole
npm run test:chaos -- redis-failover
npm run test:chaos -- postgres-failover
npm run test:chaos -- partition
npm run test:chaos -- openbao-down
npm run test:chaos -- s3-down
npm run test:load
```
Expected: each mode exits 0 and prints its assertions; the load report meets the SLO table. Copy the outputs into `docs/superpowers/reviews/2026-12-06-multi-instance-proof.md`.

- [ ] **Step 5: Commit**

```bash
git add scripts/chaos-multi-instance.mjs scripts/load-collab.mjs package.json docs/superpowers/reviews/2026-12-06-multi-instance-proof.md
git commit -m "test: add multi-instance failure and load proof"
```

---

### Task 17: Security, restore, runbooks, and documentation close-out

**Files:**
- Create: `docs/runbooks/multi-instance-operations.md`
- Create: `docs/runbooks/disaster-recovery.md`
- Create: `docs/runbooks/key-rotation.md`
- Create: `scripts/security-multi-instance.mjs`
- Modify: `docs/adr/0020-single-region-document-affinity.md`
- Modify: `docs/adr/README.md`
- Modify: `README.md` (Current limitations)
- Modify: `docs/PLATFORM.md` (horizontal scale)
- Modify: `docs/DECISION_LOG.md` (new decision entry)
- Test: `npm run typecheck`, `npm test`, `bash deploy/validate.sh`

**Interfaces:**
- Produces: operator procedures and documentation that match the shipped design. No mixed v1/v2 claim; no "single-process" limitation left uncorrected.

- [ ] **Step 1: Write the runbooks**

`multi-instance-operations.md` covers:
- first cutover (drain all v1, migration, start v2);
- rolling deploy (readiness, drain delay, 1012 reconnect);
- instance loss;
- Redis failover and blackhole;
- Postgres failover;
- DC failover and witness partition;
- dependency checklist (Postgres, Redis, OpenBao, S3);
- metrics/alerts and the acceptance SLOs.

`disaster-recovery.md` covers:
- Postgres PITR restore and verification;
- OpenBao snapshot restore and DEK unwrap check;
- object-storage restore;
- RTO/RPO measurement and sign-off.

`key-rotation.md` covers rotation, the `document_lifecycle` notification, the 60s cache backstop, and live-room eviction.

- [ ] **Step 2: Write and run the security and restore checks**

`scripts/security-multi-instance.mjs` exercises the authz matrix against two instances: wrong document, wrong bucket, wrong role, expired token, replayed token, cross-bucket move, and a deleted/rotated document. It asserts the same denial on both instances and that no response leaks another document's body. It also verifies that `/metrics` is not reachable through the public ingress configuration.

Run:
```bash
npm run test:multi
node scripts/security-multi-instance.mjs
```
Expected: all denials are identical across instances; no critical/high findings.

Record the restore drill in `disaster-recovery.md`:
```bash
# staging only
pg_basebackup ... && pg_restore ...   # or the platform PITR procedure
bao operator raft snapshot restore ...
```
Verify a restored document decrypts, history `version_seq` is contiguous, assets resolve, and the measured RTO/RPO match the spec. Attach the commands and results to the proof document.

- [ ] **Step 3: Update the architecture docs**

In ADR 0020, add a status note: retained as the fallback model; the multi-instance design chooses shared rooms with Redis fan-out and Postgres authority. In `README.md`, replace the "single region, one live copy per document" limitation with the new topology and link the design. In `PLATFORM.md`, mark horizontal scale as designed/shipped with the Redis fan-out and distributed lock model. Add a decision-log entry for "shared rooms with Redis fan-out and Postgres-authoritative writes".

- [ ] **Step 4: Run the full verification**

Run:
```bash
npm run typecheck
npm test
bash deploy/validate.sh
```
Expected: all pass. If the multi-instance stack is available, also run `npm run test:multi`, `npm run test:chaos`, and `npm run test:load` and attach the results to the proof document.

- [ ] **Step 5: Commit**

```bash
git add docs/runbooks/multi-instance-operations.md docs/runbooks/disaster-recovery.md docs/runbooks/key-rotation.md scripts/security-multi-instance.mjs docs/adr/0020-single-region-document-affinity.md docs/adr/README.md README.md docs/PLATFORM.md docs/DECISION_LOG.md
git commit -m "docs: document multi-instance operations and recovery"
```

---

## Self-Review Notes

- **Spec coverage:** Tasks 1-2 cover readiness, drain, identity, and schema; 3-7 cover Postgres authority, merge, history, and agent writes; 8-9 cover Redis fan-out and the liveness fence; 10 covers delete/rotation eviction and DEK invalidation; 11-13 cover write gating, shutdown, metrics, and caps; 14-17 cover deployment, functional proof, chaos/load, security, restore, and docs.
- **Approach C seam:** `storeDocumentRevision` and the `DocumentLocks` interface are the seam. A future owner lease can wrap them without changing clients or Redis topology. No owner-lease table is built now.
- **Unresolved infrastructure choices:** Postgres HA tooling, Valkey vs Redis OSS, ingress product, and Nomad/Consul versions are left in the deployment task because they are environment choices, not application decisions. The spec records them as open.
- **Review Focus mapping:** concurrent-window history → Task 6 + Task 15; Redis blackhole → Task 9 + Task 16; mixed-version cutover → Task 14 + Task 17; delete/rotation live room → Task 10 + Task 15; Postgres failover mid-store → Task 5 + Task 16.
