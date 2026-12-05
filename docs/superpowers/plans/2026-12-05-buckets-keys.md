# Buckets, Keys, and Path-Scoped Access Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the flat document list with S3-style `bucket` + `key` addressing and bucket/prefix-scoped JWTs, without losing document identity, collaboration rooms, comments, history, assets, or translations.

**Architecture:** A document keeps its UUID and gains an address (`bucket`, `key`, display `address`). One JWT shape carries `bucket`, `prefix`, `role`, and optional `doc`. Every document route resolves the id to its current address and enforces containment before capability checks; out-of-scope ids return 404. Listing is implemented as a testable keyset-scan roll-up over Postgres, with opaque continuation tokens bound to the query. Move is an audited two-sided operation that closes live Hocuspocus connections.

**Tech Stack:** TypeScript, Express 5, Postgres (`pg`), jose JWTs, Hocuspocus, React/Vite sandbox, MCP SDK/zod, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-05-buckets-keys-design.md`

## Global Constraints

- Bucket names: 3–63 characters, lowercase `[a-z0-9-]`, start and end with alphanumeric, no dots. Unique per deployment.
- Keys: UTF-8, NFC-normalized, no control characters, no leading/trailing `/`, no empty/`.`/`..` segments, at most 1024 bytes.
- Token prefix: `""` or ends with `/` (folder boundary). `bucket` and `prefix` claims are required in JWT mode; missing scope fails closed.
- `role` remains `viewer | commenter | editor | owner`.
- Out-of-scope document ids and lookups return `404 NoSuchKey`; explicit out-of-scope list/create/move return `403 AccessDenied`.
- `AUTH_SERVICE_TOKEN` administers buckets and cross-bucket moves only; it is never accepted by document-content routes or Hocuspocus. Dev mode without a token is a full wildcard.
- One bucket per token. No multi-scope grants, per-key ACLs, public buckets, object versioning, or XML/SigV4.
- Create at an existing key returns `409 KeyAlreadyExists`; it never overwrites.
- Move closes all live connections for the document and is audited in `document_moves`.
- Existing documents backfill to `default/<id>`.
- Run checks with `NODE_ENV=test AUTH_MODE=dev ENCRYPTION_PROVIDER=local STORAGE_PROVIDER=local TRANSLATION_PROVIDER=mock`.
- Versioned SQL migrations in `migrations/` are the only schema source of truth. `schema_migrations` stores `name`, sha256 `checksum`, `applied_at`; checksum drift is fatal. The runner uses a Postgres advisory lock, filename order, and one transaction per migration unless the file starts with `-- flowdoc:no-transaction`.
- `AUTO_MIGRATE` defaults to `false` in production and `true` in dev/test. With it false, startup checks status and fails with “run npm run db:migrate” if anything is pending; `ALLOW_PENDING_MIGRATIONS=true` is the explicit non-production test override.
- Expand/contract: bucket columns are added nullable, backfilled in batches, indexed with `CONCURRENTLY`, and tightened in a later migration.

## Decisions not fixed by the design

These are the smallest choices consistent with the design; record them in code comments where non-obvious.

- A move whose destination equals the source is a `200` no-op: no audit row, no connection close.
- A concurrent source-address mismatch (the `WHERE id/bucket/key` guard finds no row) returns `409 MoveConflict`.
- An invalid or binding-mismatched continuation token returns `400 InvalidContinuationToken`.
- A document-scoped dev token uses the document key's parent folder as its token prefix; the `doc` claim keeps it narrowed to that document. A missing folder becomes `""`.
- A dev scope token may name a bucket that does not exist yet; bucket routes still return `404 NoSuchBucket` until it is created.
- Deprecated `GET /api/documents` keeps its `{documents}` shape, lists the scope's `sort=updated` order, and caps at 1000 results. It accepts `?bucket=` only for the service token or dev wildcard.
- The `move` route accepts the service token as the only cross-bucket authority; a scope token must contain both source and destination.

## File Structure

- Create `packages/server/src/scope.ts` — validation, containment, slug, LIKE escaping, continuation-token codec.
- Create `packages/server/src/scope.test.ts` — pure tests for the above.
- Create `packages/server/src/bucket-listing.ts` — keyset scan roll-up for `sort=key` and `sort=updated`.
- Create `packages/server/src/bucket-listing.test.ts` — fake-fetch algorithm tests.
- Create `packages/server/src/buckets-db.ts` — bucket CRUD, listing SQL, lookup, move transaction/audit.
- Create `packages/server/src/buckets-http.test.ts` — HTTP auth/scope tests for bucket routes.
- Modify `packages/server/src/types.ts` — address fields, error `code`, new error classes.
- Modify `packages/server/src/db.ts` — address-aware summaries and create/move helpers; remove `initSchema` as the schema source of truth.
- Create `migrations/0001_baseline.sql`, `migrations/0002_buckets_keys_expand.sql`, `migrations/0003_buckets_keys_constraints.sql` — versioned schema history.
- Create `packages/server/src/migrations.ts`, `packages/server/src/migrations-startup.ts`, `packages/server/src/migrate-cli.ts` — runner, startup gate, CLI.
- Create `packages/server/src/migrations.test.ts` — fresh/idempotent/drift/lock/no-transaction/auto-migrate tests (Postgres-backed, opt-in via `TEST_DATABASE_URL`).
- Modify `mise.toml`, root `package.json`, `.env.example`, `Dockerfile`, `scripts/migrate-ci.mjs` — migration commands and CI from an empty database.
- Modify `packages/server/src/auth-types.ts` — scope claims.
- Modify `packages/server/src/auth-jwt.ts` — required bucket/prefix, optional doc.
- Modify `packages/server/src/auth-dev.ts` — document and scope dev tokens.
- Modify `packages/server/src/auth.ts` — containment-aware document access, collection/admin scopes.
- Modify `packages/server/src/collab.ts` — address containment for Hocuspocus.
- Modify `packages/server/src/api.ts` — canonical bucket routes, move, aliases, errors.
- Modify `packages/server/src/auth.test.ts`, `auth-jwt-mode.test.ts`, `api-auth-http.test.ts` — new claims and boundaries.
- Modify `apps/web/src/api.ts`, `pages/DocumentsPage.tsx`, `pages/DocumentPage.tsx`, `styles.css` — bucket/prefix browsing and address display.
- Modify `packages/mcp/src/api.ts`, `server.ts` — bucket-aware list/create and `COLLAB_BUCKET`.
- Modify `docs/openapi.json`, `docs/API.md`, `docs/SECURITY.md`, `docs/embedding-guide.html` — new contract.
- Regenerate `docs/mcp-tools.json`.
- Modify `scripts/e2e.mjs` — two-bucket isolation, 404, move, Hocuspocus rejection.

---

### Task 1: Scope primitives and continuation tokens

**Files:**
- Create: `packages/server/src/scope.ts`
- Test: `packages/server/src/scope.test.ts`

**Interfaces:**
- Consumes: `HttpError` from `./types.js`.
- Produces:
  - `type Scope = {bucket: string; prefix: string; documentId?: string}`
  - `type DocumentAddress = {id: string; bucket: string; key: string}`
  - `validateBucketName(value: unknown): string`
  - `validateKey(value: unknown): string`
  - `validateTokenPrefix(value: unknown): string`
  - `validateListPrefix(value: unknown): string`
  - `inScope(scope: Scope, doc: DocumentAddress): boolean`
  - `scopeContains(scope: Pick<Scope, 'bucket' | 'prefix'>, address: {bucket: string; key: string}): boolean`
  - `escapeLike(value: string): string`
  - `slugify(title: string): string`
  - `encodeContinuationToken(payload: ContinuationPayload): string`
  - `decodeContinuationToken(token: string, expected: ContinuationBinding): ContinuationPayload`

- [ ] **Step 1: Write the failing tests**

Cover: valid/invalid bucket names; NFC normalization; control chars; leading/trailing slash; empty/`.`/`..` segments; 1024-byte limit; token prefix must end in `/` and `/contracts/` does not contain `/contracts-secret/x`; list prefixes need not end in `/`; `escapeLike('a\\b%c_d') === 'a\\\\b\\%c\\_d'`; `slugify('Master Services Agreement!') === 'master-services-agreement'`; continuation round-trip and rejection when bucket/prefix/delimiter/sort differ; `slugify('***') === 'document'`.

- [ ] **Step 2: Run tests and verify failure**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- scope.test.ts`
Expected: FAIL because `./scope.js` does not exist.

- [ ] **Step 3: Implement `scope.ts`**

Use `Buffer.byteLength(key, 'utf8')` for the 1024-byte check. Normalize with `value.normalize('NFC')`. Reject `/[\u0000-\u001f\u007f-\u009f]/u`. Bucket regex: `/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/`. Continuation tokens are base64url JSON with a version field and all binding fields; throw `HttpError(400, 'Invalid continuation token', 'InvalidContinuationToken')` on any decode/binding failure. `inScope` adds the optional `doc` narrowing on top of `scopeContains`.

- [ ] **Step 4: Run tests and verify pass**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- scope.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/scope.ts packages/server/src/scope.test.ts
git commit -m "feat: add bucket key validation and continuation tokens"
```

---

### Task 2: Schema, address-aware summaries, and document lifecycle

**Files:**
- Modify: `packages/server/src/types.ts`
- Modify: `packages/server/src/db.ts`
- Test: `packages/server/src/scope.test.ts` (already covers address validation); behavior is covered by HTTP and E2E tests in Tasks 6–7.

**Interfaces:**
- Consumes: Task 1 validation.
- Produces:
  - `DocumentSummary = {id; bucket; key; address; title; createdAt; updatedAt}`
  - `DocumentLocation = {id; bucket; key}`
  - `HttpError` gains optional `code`; `KeyAlreadyExistsError`, `NoSuchBucketError`, `NoSuchKeyError`, `AccessDeniedError`.
  - Schema is owned by Task 2A's migrations, not by `db.ts`; `db.ts` keeps only runtime queries.
  - `getDocumentLocation(id): Promise<DocumentLocation | null>`
  - `getDocument(id): Promise<DocumentSummary | null>`
  - `createDocumentRecord(id, bucket, key, title, state): Promise<DocumentSummary>` (throws `KeyAlreadyExistsError`)
  - `renameDocument(id, title)` unchanged but returns the new summary.
  - `moveDocumentRecord(id, from, to, actor): Promise<DocumentSummary>` (transaction; audit row; `409 KeyAlreadyExists`/`409 MoveConflict`).

- [ ] **Step 1: Write failing HTTP-independent assertions**

Add to `scope.test.ts` a small test that `new KeyAlreadyExistsError()` has `status 409` and `code 'KeyAlreadyExists'`, and that `DocumentSummary` mapping includes `address` (test a tiny exported `toDocumentSummary` helper from `db.ts` or `types.ts`). If exporting a mapper would leak a DB row shape, export a pure `addressOf(bucket, key)` helper instead and assert `addressOf('acme','contracts/msa') === 'acme/contracts/msa'`.

- [ ] **Step 2: Run and verify failure**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- scope.test.ts`
Expected: FAIL for missing exports.

- [ ] **Step 3: Implement address-aware lifecycle**

Update every `RETURNING`/`SELECT` that feeds `toSummary` to include `bucket, key`. `moveDocumentRecord` opens a transaction, updates with `WHERE id=$1 AND bucket=$2 AND key=$3`, inserts the audit row into `document_moves`, commits, and maps `23505` to `KeyAlreadyExistsError` and a zero-row update to `HttpError(409, 'Document moved concurrently', 'MoveConflict')`. Do not swallow encryption errors. Schema DDL is Task 2A.

- [ ] **Step 4: Run the full server suite**

Run: `NODE_ENV=test AUTH_MODE=dev ENCRYPTION_PROVIDER=local STORAGE_PROVIDER=local TRANSLATION_PROVIDER=mock npm test -w @lexical-collab/server`
Expected: existing tests that still assume the old signature fail; note them for Tasks 4–6 rather than weakening the implementation.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/types.ts packages/server/src/db.ts packages/server/src/scope.test.ts
git commit -m "feat: add bucket schema and address-aware document storage"
```

---

### Task 2A: Versioned SQL migrations replace `initSchema()`

**Files:**
- Create: `migrations/0001_baseline.sql`
- Create: `migrations/0002_buckets_keys_expand.sql`
- Create: `migrations/0003_buckets_keys_constraints.sql`
- Create: `packages/server/src/migrations.ts`
- Create: `packages/server/src/migrations-startup.ts`
- Create: `packages/server/src/migrate-cli.ts`
- Create: `packages/server/src/migrations.test.ts`
- Create: `scripts/migrate-ci.mjs`
- Modify: `packages/server/src/db.ts`, `packages/server/src/index.ts`, `packages/server/src/env.ts`
- Modify: `package.json`, `mise.toml`, `.env.example`, `Dockerfile`, `README.md`, `docs/embedding-guide.html`

**Interfaces:**
- Consumes: Task 2's runtime queries; no schema DDL remains in `db.ts`.
- Produces:
  - `runMigrations(options): Promise<MigrationRunResult>`
  - `getMigrationStatus(options): Promise<MigrationStatus>`
  - `createMigration(name, dir?)`
  - `rollbackMigration(number, options)` for dev
  - `prepareDatabase(options): Promise<void>` used by startup
  - `schema_migrations(name text primary key, checksum text not null, applied_at timestamptz not null default now())`
  - Scripts `db:migrate`, `db:migrate:status`, `db:migrate:create`, `db:migrate:down`, `db:migrate:ci`
  - Env `AUTO_MIGRATE` (default `NODE_ENV !== 'production'`) and `ALLOW_PENDING_MIGRATIONS` (default false, refused in production).

- [ ] **Step 1: Write failing migration tests**

`migrations.test.ts` is opt-in: `const url = process.env.TEST_DATABASE_URL; const describeDb = url === undefined ? describe.skip : describe;`. Each suite creates a random schema, runs against `runMigrations({connectionString:url, schema})`, and drops the schema in `afterAll`. Cover:
- fresh apply from an empty schema applies `0001`, `0002`, `0003` in order and creates `schema_migrations`;
- a second run is a no-op;
- changing an applied row's checksum makes both `runMigrations` and `getMigrationStatus` report drift and refuse;
- two runners started with `Promise.all` both finish and every migration is recorded once (the advisory lock serializes them);
- a temporary `-- flowdoc:no-transaction` migration containing `CREATE INDEX CONCURRENTLY` applies, proving it did not run in a transaction;
- a temporary migration without the directive containing the same statement fails;
- `prepareDatabase({autoMigrate:true,...})` applies migrations; `autoMigrate:false` with pending migrations rejects with “run npm run db:migrate”; `autoMigrate:false, allowPending:true` resolves;
- `rollbackMigration(2)` removes `0002` and its schema effects in a fresh schema.
Also unit-test the statement splitter (dollar quotes, strings, comments) without Postgres.

- [ ] **Step 2: Run and verify failure**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@localhost:5434/lexical NODE_ENV=test npm test -w @lexical-collab/server -- migrations.test.ts`
Expected: FAIL because `migrations.ts` does not exist.

- [ ] **Step 3: Implement the runner and CLI**

`migrations.ts` uses one `pg` `Client`, `SET search_path` when a schema is supplied, and `SELECT pg_advisory_lock(1178816855)` / `pg_advisory_unlock` around the run. Create `schema_migrations` before applying. Read only `NNNN_name.sql` (exclude `*.down.sql`), sort by filename, sha256 the exact bytes, compare applied checksums, and throw a message naming the drifted file. Normal files run in `BEGIN`/`COMMIT` with the history insert inside the transaction. A file whose first non-whitespace line is `-- flowdoc:no-transaction` is split into statements (single/double quotes, dollar quotes, line and block comments respected) and each statement runs in autocommit. Provide `.down.sql` rollback files for `0002` and `0003`; `0001` has none because it is the baseline.

`0001_baseline.sql` is the current pre-bucket schema (documents, keys, assets, variants, comments, versions, translations) with `IF NOT EXISTS`/`ADD COLUMN IF NOT EXISTS` so an existing database adopts it safely. `0002_buckets_keys_expand.sql` starts with `-- flowdoc:no-transaction`, creates `buckets`, seeds `default`, adds nullable `documents.bucket/key`, runs a batched PL/pgSQL backfill procedure (`bucket='default'`, `key=id`, 1000 rows per batch, `COMMIT` between batches), creates `documents_bucket_key_idx`, the `text_pattern_ops` index, and the bucket/updated index with `CONCURRENTLY`. `0003_buckets_keys_constraints.sql` sets `bucket` default and both columns `NOT NULL`, adds the FK in a `DO` block, and creates `document_moves` plus its index.

`migrate-cli.ts` parses `up|status|create|down`; `status` prints applied/pending/drifted and exits non-zero on drift or pending. `create` writes the next `NNNN-<slug>.sql` scaffold. `down` is refused when `NODE_ENV=production`.

- [ ] **Step 4: Wire startup, scripts, env, Docker, and CI**

Delete `initSchema` from `db.ts` and its call from `index.ts`; call `prepareDatabase` before listening. Add the env flags and examples. Root scripts call the CLI through `tsx`. `Dockerfile` copies `/app/migrations` into the runtime image and documents `node packages/server/dist/migrate-cli.js up` for production deploys. `mise.toml` gains migrate tasks; `ci` starts Postgres, runs the test suite with `TEST_DATABASE_URL`, builds, then runs `db:migrate:ci` (an ephemeral `lexical-ci` compose project on port 5435) and `db:migrate:status` against it, proving an empty database migrates. Update README quick start and embedding-guide deploy notes.

- [ ] **Step 5: Run tests and verify pass**

Run: `npm run db:up && TEST_DATABASE_URL=postgres://lexical:lexical@localhost:5434/lexical NODE_ENV=test npm test -w @lexical-collab/server -- migrations.test.ts`
Expected: PASS, including the drift, concurrency, and no-transaction tests.

- [ ] **Step 6: Commit**

```bash
git add migrations packages/server/src/migrations.ts packages/server/src/migrations-startup.ts packages/server/src/migrate-cli.ts packages/server/src/migrations.test.ts packages/server/src/db.ts packages/server/src/index.ts packages/server/src/env.ts scripts/migrate-ci.mjs package.json mise.toml .env.example Dockerfile README.md docs/embedding-guide.html
git commit -m "feat: add versioned SQL migrations and auto-migrate startup gate"
```

---

### Task 3: Listing roll-up and keyset pagination

**Files:**
- Create: `packages/server/src/bucket-listing.ts`
- Test: `packages/server/src/bucket-listing.test.ts`

**Interfaces:**
- Consumes: Task 1 `escapeLike`, continuation codec; Task 2 `ListableDocument`.
- Produces:
  - `type ListableDocument = {id; bucket; key; title; createdAt; updatedAt}`
  - `type ListingPage = {documents: ListableDocument[]; commonPrefixes: string[]; isTruncated: boolean; lastScannedKey?: string; lastUpdated?: {updatedAt: string; id: string}}`
  - `collectKeyListing(options): Promise<ListingPage>` where options are `{prefix, delimiter?: '/', maxKeys, startAfter?, include, fetchRows(after, limit)}`.
  - `collectUpdatedListing(options): Promise<ListingPage>` where options are `{prefix, maxKeys, startAfter?: {updatedAt,id}, include, fetchRows(cursor, limit)}`.

- [ ] **Step 1: Write failing algorithm tests**

Use fake in-memory `fetchRows` implementations. Cover:
- lexicographic order and `maxKeys` count where one `commonPrefix` counts as one;
- delimiter roll-up: `contracts/2025/a`, `contracts/2025/b`, `contracts/2026/c`, `contracts/msa` → docs `contracts/msa`, prefixes `contracts/2025/`, `contracts/2026/`;
- page boundary in the middle of a common-prefix group: first page ends at `contracts/2025/`, continuation resumes after the whole group and never re-emits it or splits it;
- a page boundary after a document does not duplicate that document;
- out-of-scope rows passed by a malicious/buggy fetch are skipped and do not count;
- `isTruncated` is false when the last item exactly fills `maxKeys`;
- `sort=updated` pagination uses `(updatedAt,id)` and returns no common prefixes.

- [ ] **Step 2: Run and verify failure**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- bucket-listing.test.ts`
Expected: FAIL because the module is missing.

- [ ] **Step 3: Implement the roll-up**

Scan in batches (`SCAN_BATCH = 200`). Keep a `nextRow` buffer and a cursor equal to the last raw key scanned. For a common prefix, consume every buffered/fetched row whose key starts with that prefix before recording the cursor; this makes the continuation token the last raw key of the group. Count each document and each distinct common prefix as one key. After filling `maxKeys`, peek one viable row (after `include` filtering) to set `isTruncated`. For updated sort, cursor is the last emitted `(updatedAt,id)` and resume uses a strict tuple comparison. Never emit a document outside `include`.

- [ ] **Step 4: Run tests and verify pass**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- bucket-listing.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/bucket-listing.ts packages/server/src/bucket-listing.test.ts
git commit -m "feat: add S3-style listing roll-up and continuation paging"
```

---

### Task 4: Scope claims in JWT verification and dev tokens

**Files:**
- Modify: `packages/server/src/auth-types.ts`
- Modify: `packages/server/src/auth-jwt.ts`
- Modify: `packages/server/src/auth-dev.ts`
- Modify: `packages/server/src/auth.test.ts`

**Interfaces:**
- Consumes: Task 1 validation.
- Produces:
  - `AccessClaims = {actor: Actor; bucket: string; prefix: string; role: DocumentRole; documentId?: string; wildcard?: true}`
  - `assertClaimsAccess(claims, location: DocumentAddress, capability)` (Task 5 finalizes error mapping; this task can export it and update tests).
  - `signDevToken({role, name?, bucket, prefix?, documentId?})`.
  - `createJwtVerifier` rejects missing/non-string `bucket`, missing `prefix`, invalid bucket/prefix, and invalid `doc`; accepts tokens with or without `doc`.

- [ ] **Step 1: Write failing tests**

Update token builder helpers to add `bucket: 'acme'`, `prefix: 'contracts/'`, and optional `doc`. Add tests: valid scope token maps `bucket/prefix`; token without `doc` is accepted; token missing `bucket` or `prefix` is rejected; invalid prefix (`contracts` without trailing slash) is rejected; document token still maps `documentId`; dev scope token round-trips; dev document token includes `doc` plus the supplied bucket/prefix.

- [ ] **Step 2: Run and verify failure**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- auth.test.ts`
Expected: FAIL on missing claims/exports.

- [ ] **Step 3: Implement claim mapping and signing**

In `auth-jwt.ts`, read `bucket` with a new scope reader that converts `HttpError` from `validateBucketName` into `AccessTokenError`. Read `prefix` as a required string (empty allowed) and validate with `validateTokenPrefix`. Keep `doc` optional and non-empty when present. In `auth-dev.ts`, include `bucket`, `prefix ?? ''`, and `doc` only when `documentId` is supplied.

- [ ] **Step 4: Run tests and verify pass**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- auth.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth-types.ts packages/server/src/auth-jwt.ts packages/server/src/auth-dev.ts packages/server/src/auth.test.ts
git commit -m "feat: add bucket and prefix claims to access tokens"
```

---

### Task 5: Containment-aware REST and Hocuspocus authorization

**Files:**
- Modify: `packages/server/src/auth.ts`
- Modify: `packages/server/src/collab.ts`
- Modify: `packages/server/src/auth-jwt-mode.test.ts`
- Modify: `packages/server/src/api-auth-http.test.ts` (mocks and token builder only; route behavior in Task 6)

**Interfaces:**
- Consumes: Tasks 1, 2, 4.
- Produces:
  - `requireDocumentAccess(req, id, capability)` loads `getDocumentLocation(id)`; missing/out-of-scope → `404 NoSuchKey`; capability failure → `403 Insufficient permissions`.
  - `resolveScopeAccess(req, requestedBucket?): Promise<RequestScope>` with `{actor,bucket,prefix,wildcard,service,admin,documentId?,role}`. Document tokens cannot list/create.
  - `requireBucketAdmin(req): Promise<Actor>` (dev wildcard or service token).
  - `authenticateConnection(documentName, token)` accepts a `doc`-narrowed or scope token; service token is not accepted.
  - `authorizeCollaborationConnection(..., locate = getDocumentLocation)` loads `{bucket,key}`, applies `inScope`, and sets read-only from role.

- [ ] **Step 1: Write failing authorization tests**

Update mocks to provide `getDocumentLocation` returning `{id, bucket:'acme', key:'contracts/msa'}` for the test id and another bucket for the other id. Add tests:
- a scope token with a matching prefix can read; a token for another bucket gets 404 (not 403);
- a document token for the wrong document gets 404; a document token cannot list/create;
- the service token is rejected on a document route and on Hocuspocus;
- Hocuspocus accepts a scope token only when the document location is inside its prefix, rejects out-of-scope with “Document not found”, and keeps the viewer/commenter/editor/owner read-only matrix;
- dev no-token remains an owner wildcard for REST and Hocuspocus.

- [ ] **Step 2: Run and verify failure**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- auth-jwt-mode.test.ts api-auth-http.test.ts`
Expected: FAIL on old 403 assumptions and missing exports.

- [ ] **Step 3: Implement authorization**

Use `inScope` for document access, but map failures to 404. For `resolveScopeAccess`, try the service token first, then dev no-token wildcard, then verified JWT. A JWT with `documentId` is rejected for collection/admin scopes with 403 `AccessDenied`. `admin` is true only for service/dev wildcard. `authenticateConnection` keeps signature verification in `auth.ts` and delegates address containment to `collab.ts`.

- [ ] **Step 4: Run tests and verify pass**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- auth-jwt-mode.test.ts api-auth-http.test.ts`
Expected: PASS for the updated auth tests (route-level bucket tests come next).

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/auth.ts packages/server/src/collab.ts packages/server/src/auth-jwt-mode.test.ts packages/server/src/api-auth-http.test.ts
git commit -m "feat: enforce bucket scope on REST and collaboration access"
```

---

### Task 6: Bucket database operations and audited move

**Files:**
- Create: `packages/server/src/buckets-db.ts`
- Modify: `packages/server/src/db.ts` (move helper if not already there)
- Test: `packages/server/src/bucket-listing.test.ts` or a new `buckets-db.test.ts` for pure error mapping; HTTP behavior in Task 7.

**Interfaces:**
- Consumes: Tasks 1–3, `pool`, `keyAlreadyExists`.
- Produces:
  - `BucketSummary = {name; displayName?: string; createdAt: string; createdBy?: string}`
  - `listBuckets(): Promise<BucketSummary[]>`, `getBucket(name)`, `createBucket(name, displayName, actor)`, `deleteBucket(name)`.
  - `lookupDocument(bucket, key): Promise<DocumentSummary | null>`.
  - `listBucketDocuments(scope, bucket, query): Promise<ListResponse>` implementing SQL fetches for `sort=key`/`sort=updated`, scope filtering, continuation binding, and the response envelope.
  - `moveDocument` remains in `db.ts` (Task 2) so the transaction owns both tables.

- [ ] **Step 1: Write failing tests**

For pure pieces export `parseListQuery(raw)` from `buckets-db.ts` and test: default `maxKeys` 100; 1–1000 accepted; 0/1001/non-integer rejected with 400; delimiter omitted or `/`; other delimiters rejected; sort defaults to `key`; `sort=updated` ignores a delimiter; effective prefix defaults to the scope prefix; a query prefix outside the scope is rejected with 403 `AccessDenied`; continuation token binding mismatch is rejected.

- [ ] **Step 2: Run and verify failure**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- buckets-db.test.ts`
Expected: FAIL because the module is missing.

- [ ] **Step 3: Implement bucket SQL and list query parsing**

Bucket deletion distinguishes `404 NoSuchBucket`, `403 AccessDenied` for `default`, and `409 BucketNotEmpty`; use a single `DELETE ... WHERE name=$1 AND NOT EXISTS (...)` then re-check existence for the error. Listing SQL uses `key LIKE $2 ESCAPE '\\'` and the `text_pattern_ops` index, plus `key > $last` or `(updated_at,id) < (...)`. Pass `include` as `scopeContains` plus an effective-prefix check. Build the response with `bucket`, `prefix`, `delimiter`, `maxKeys`, `isTruncated`, `documents`, `commonPrefixes`, and `nextContinuationToken` only when truncated.

- [ ] **Step 4: Run tests and verify pass**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- buckets-db.test.ts bucket-listing.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/buckets-db.ts packages/server/src/buckets-db.test.ts packages/server/src/db.ts
git commit -m "feat: add bucket CRUD, lookup, and listing queries"
```

---

### Task 7: Canonical HTTP routes, aliases, move, and dev tokens

**Files:**
- Modify: `packages/server/src/api.ts`
- Create/Modify: `packages/server/src/buckets-http.test.ts`
- Modify: `packages/server/src/api-auth-http.test.ts`
- Modify: `packages/server/src/openapi.test.ts` only if route discovery needs it.

**Interfaces:**
- Consumes: Tasks 2–6.
- Produces routes:
  - `GET/POST /api/buckets`, `GET/DELETE /api/buckets/:bucket`
  - `GET/POST /api/buckets/:bucket/documents`
  - `GET /api/buckets/:bucket/documents/lookup?key=`
  - `POST /api/documents/:id/move`
  - Deprecated `GET/POST /api/documents`
  - `POST /api/dev/token` accepts document or scope target (not both).
  - Error responses include `{error, code?}`.

- [ ] **Step 1: Write failing HTTP tests**

In `buckets-http.test.ts`, mock `db.js` and `buckets-db.js`. Cover:
- list uses the token's bucket and effective prefix; a query prefix outside the scope is 403; another bucket is 403; unknown bucket 404;
- create requires write, rejects document tokens, generated keys use `prefix + slug(title)` with `-2` retry, explicit duplicate is 409, explicit out-of-scope key is 403;
- lookup outside the prefix is 404 and does not call the DB for another bucket;
- move: owner within scope succeeds and closes connections; non-owner 403; destination outside prefix 403; service token crosses buckets; destination collision 409; out-of-scope source id 404;
- bucket CRUD: admin only, duplicate 409, delete non-empty 409, delete `default` 403;
- dev token: document target resolves bucket/prefix, scope target works, both targets 400, missing both 400.
Update `api-auth-http.test.ts` expectations: a token for document A on document B now returns 404, and service-token document routes return 401.

- [ ] **Step 2: Run and verify failure**

Run: `NODE_ENV=test AUTH_MODE=dev npm test -w @lexical-collab/server -- buckets-http.test.ts api-auth-http.test.ts`
Expected: FAIL with 404 missing routes.

- [ ] **Step 3: Implement routes and error codes**

Mount canonical routes before the deprecated aliases. Use `pathParam` for bucket names and `validateBucketName`. For list/create, resolve the scope with the explicit bucket so a mismatch is 403 before any DB work. For lookup, require `read`, no `doc`, and return 404 outside the prefix. For create, generate keys only from `prefix + slug(title)`; retry generated collisions at most 100 times. For move, call `resolveScopeAccess(req)`, load the source location, enforce owner/admin and two-sided containment, validate the destination, call `moveDocumentRecord`, then `hocuspocus.closeConnections(id)`. In the error middleware, include `code` when present.

- [ ] **Step 4: Run tests and verify pass**

Run: `NODE_ENV=test AUTH_MODE=dev npm test -w @lexical-collab/server`
Expected: PASS for the full server suite.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/api.ts packages/server/src/buckets-http.test.ts packages/server/src/api-auth-http.test.ts
git commit -m "feat: add bucket routes, lookup, move, and scoped dev tokens"
```

---

### Task 8: Web sandbox bucket browsing

**Files:**
- Modify: `apps/web/src/api.ts`
- Modify: `apps/web/src/pages/DocumentsPage.tsx`
- Modify: `apps/web/src/pages/DocumentPage.tsx`
- Modify: `apps/web/src/styles.css`

**Interfaces:**
- Consumes: canonical bucket routes.
- Produces:
  - `DocumentSummary` includes `bucket`, `key`, `address`.
  - `BucketSummary`.
  - `listBuckets()`, `listBucketDocuments(bucket, {prefix?, delimiter?, maxKeys?, continuationToken?, sort?})`, `createDocument(bucket, title?, key?)` (canonical POST).
  - Documents page: bucket selector, prefix filter, address line, canonical create/list.
  - Document page: displays the document address.

- [ ] **Step 1: Write the failing verification check**

Run: `npm run typecheck -w @lexical-collab/web`
Expected: PASS before edits (baseline). The change is verified by the app typecheck after the API types grow; no new unit test is practical for the sandbox UI.

- [ ] **Step 2: Implement the client and pages**

`listDocuments` may remain for the alias, but the page must use `listBuckets` + `listBucketDocuments`. Load buckets on mount; choose `default` when present, otherwise the first bucket. Re-fetch the document list when the bucket or prefix changes. Show `document.address` beneath the title. Create through the selected bucket. Use a new `.bucket-controls` style block matching the existing header controls.

- [ ] **Step 3: Run typecheck and build**

Run: `npm run typecheck -w @lexical-collab/web`
Expected: PASS.
Run: `npm run build -w @lexical-collab/web`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/pages/DocumentsPage.tsx apps/web/src/pages/DocumentPage.tsx apps/web/src/styles.css
git commit -m "feat: browse buckets and prefixes in the web sandbox"
```

---

### Task 9: MCP bucket-aware tools

**Files:**
- Modify: `packages/mcp/src/api.ts`
- Modify: `packages/mcp/src/server.ts`
- Regenerate: `docs/mcp-tools.json`

**Interfaces:**
- Consumes: canonical bucket routes.
- Produces:
  - `COLLAB_BUCKET` discovery; when unset and exactly one bucket is visible, use it; otherwise bucket-scoped tools require `bucket`.
  - `listDocuments({bucket?, prefix?, delimiter?, maxKeys?, continuationToken?})` → list response.
  - `createDocument({bucket?, title?, key?})` → summary with address.
  - `list_buckets` tool.
  - `list_documents` inputs `bucket`, `prefix`, `delimiter`, `maxKeys`, `continuationToken`.
  - `create_document` inputs `bucket`, `key`, `title`.

- [ ] **Step 1: Write the failing manifest test**

Run: `NODE_ENV=test npm test -w @lexical-collab/mcp -- mcp-docs.test.ts`
Expected: PASS against the old manifest (baseline). After adding tools/inputs, run `npm run docs:mcp` then the test must pass against the new manifest.

- [ ] **Step 2: Implement the client and tools**

`resolveBucket(explicit?)` uses the explicit bucket, then `COLLAB_BUCKET`, then the exactly-one-visible rule, else throws a `CollabApiError` explaining that `bucket` is required. Keep document-id tools unchanged. Format documents with `address`; list output includes `commonPrefixes`/`isTruncated` when present. Add `list_buckets`.

- [ ] **Step 3: Regenerate and verify**

Run: `npm run docs:mcp`
Expected: writes `docs/mcp-tools.json`.
Run: `NODE_ENV=test npm run docs:mcp:check`
Expected: “MCP tool reference is up to date”.
Run: `NODE_ENV=test npm test -w @lexical-collab/mcp`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add packages/mcp/src/api.ts packages/mcp/src/server.ts docs/mcp-tools.json
git commit -m "feat: make MCP tools bucket and prefix aware"
```

---

### Task 10: OpenAPI, API docs, security docs, and embedding guide

**Files:**
- Modify: `docs/openapi.json`
- Modify: `docs/API.md`
- Modify: `docs/SECURITY.md`
- Modify: `docs/embedding-guide.html`

**Interfaces:**
- Consumes: Task 7 routes.
- Produces: documented claims (`bucket`, `prefix`, optional `doc`), bucket routes, list parameters, move, address fields, service-token limits, and error codes.

- [ ] **Step 1: Run the failing OpenAPI test**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- openapi.test.ts`
Expected: FAIL after Task 7 because new `app.*` routes are absent from `docs/openapi.json`.

- [ ] **Step 2: Update the documents**

Add OpenAPI tags `Buckets`, paths for every new route, query parameters (`prefix`, `delimiter`, `max-keys`, `continuation-token`, `sort`), `MoveDocumentRequest`, `BucketSummary`, `BucketListResponse`, `BucketDocumentListResponse`, and error `code` fields. Update `DocumentSummary` with `bucket`, `key`, `address`. In `API.md`, replace the flat collection description with scope rules/routes and the deprecated aliases. In `SECURITY.md`, describe scoped JWTs and the service token's reduced role. In `embedding-guide.html`, update the example JWT and mention bucket/prefix/address plus the two-sided move rule.

- [ ] **Step 3: Run the docs tests**

Run: `NODE_ENV=test npm test -w @lexical-collab/server -- openapi.test.ts docs-http.test.ts`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add docs/openapi.json docs/API.md docs/SECURITY.md docs/embedding-guide.html
git commit -m "docs: document bucket keys and scoped access"
```

---

### Task 11: E2E bucket isolation, move, and Hocuspocus rejection

**Files:**
- Modify: `scripts/e2e.mjs`

**Interfaces:**
- Consumes: all server routes and Hocuspocus.
- Produces: an appended direct-API block that runs before the browser setup or after the main browser flow, using only `fetch` and the dev token endpoint.

- [ ] **Step 1: Add failing assertions**

Create buckets `e2e-alpha` and `e2e-beta` as the dev wildcard. Mint one scope token per bucket and one document token per created document. Assert:
- each token lists only its bucket's document;
- a document id from the other bucket returns 404 on GET, comments, history, assets, and translations;
- create at an existing key is 409;
- move within the alpha scope succeeds and writes an audit row (checked through the DB client already used by the E2E script);
- moving a beta document with the alpha token is 403; the admin/dev wildcard performs a cross-bucket move;
- a Hocuspocus connection with the wrong-bucket token is rejected. Use the installed `@hocuspocus/provider` (hoisted by the React workspace) or a raw WebSocket handshake; if neither can be driven reliably, drive the same rejection through `authorizeCollaborationConnection`—but record the reason in the script comment and final report.

- [ ] **Step 2: Run the suite when Docker is available**

Run: `npm run e2e`
Expected: the new assertions print one line each and the suite exits 0. If Docker is unavailable, record the exact failure (`docker info` output) for the final report.

- [ ] **Step 3: Commit**

```bash
git add scripts/e2e.mjs
git commit -m "test: cover two-bucket isolation and audited moves in e2e"
```

---

### Task 12: Full verification

**Files:** none.

- [ ] **Step 1: Run the CI gate with the required environment**

```bash
export NODE_ENV=test AUTH_MODE=dev ENCRYPTION_PROVIDER=local STORAGE_PROVIDER=local TRANSLATION_PROVIDER=mock
npm run db:up
export TEST_DATABASE_URL=postgres://lexical:lexical@localhost:5434/lexical
npm run db:migrate
npm run db:migrate:status
npm run docs:mcp:check
npm run typecheck
npm test
npm run build
mise run ci
```

Expected: every command exits 0. Capture the summaries for the final report.

- [ ] **Step 2: Run E2E when Docker is available**

Run: `npm run e2e`
Expected: exits 0. If not runnable, capture `docker info` and the exact error.

- [ ] **Step 3: Final commit (only if verification needed a fix)**

Commit any verification-only fix separately. Do not squash the task commits.
