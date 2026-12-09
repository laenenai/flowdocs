# FlowDoc import/export operator runbook

This runbook covers the shipped v1 HTTP surface:
`GET /api/documents/:id/export` and multipart
`POST /api/buckets/:bucket/documents/import`. Import supports `mode=new` only;
`replace` is a v1.1 roadmap item. See [ADR 0017](../adr/0017-flowdoc-import-export.md)
and the [API contract](../API.md#flowdoc-export-and-import) for format details.

## Data-loss-prevention warning (D2)

A `.flowdoc` file is a **plaintext ZIP**, including its Lexical JSON and image
bytes. Although documents and assets are encrypted at rest by the running
service, an exported archive is **not encrypted at rest** and no longer has the
server's encryption, authorization, or crypto-shredding protection. Handle it
like any other sensitive document: restrict download permissions, store it only
in approved encrypted storage, apply DLP and retention policy, and securely
remove temporary copies.

Export responses are attachments with `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`. These response headers reduce accidental
caching/content sniffing; they do not encrypt the file. Archive export requires
document `owner`, content export requires `read`, and both directions are
audited.

## Configuration and capacity (D3)

Limits are positive integer environment variables read at server startup.
Restart after changing them.

| Setting | Default | Operational meaning |
| --- | ---: | --- |
| `FLOWDOC_MAX_BYTES` | 100 MiB (104,857,600 bytes) | Multipart import file cap; hard cap 250 MiB |
| `FLOWDOC_EXPORT_MAX_BYTES` | 250 MiB (262,144,000 bytes) | Export preflight and built-ZIP cap; independent of import, hard cap 1 GiB |
| `FLOWDOC_IMPORT_CONCURRENCY` | 1 | Concurrent imports; hard cap 4 |
| `FLOWDOC_EXPORT_CONCURRENCY` | 2 | Concurrent exports; hard cap 8 |
| `FLOWDOC_MAX_HISTORY_VERSIONS` | 200 | Latest history versions eligible for export |
| `FLOWDOC_MAX_DOCUMENT_NODES` / `FLOWDOC_MAX_DOCUMENT_DEPTH` | 100,000 / 100 | Per-document node / nesting limits |
| `FLOWDOC_MAX_TOTAL_NODES` | 500,000 | Document + history aggregate node cap; hard cap 2,000,000 |
| `FLOWDOC_MAX_WARNINGS` | 1,000 | Aggregate warning cap; hard cap 10,000 |
| `FLOWDOC_MAX_TOTAL_PIXELS` | 80,000,000 | Aggregate imported image pixels; hard cap 200,000,000 |
| `FLOWDOC_MAX_DECRYPTED_BYTES` | 512 MiB | Decrypted import working-set cap; hard cap 1 GiB |
| `FLOWDOC_MAX_REQUEST_MS` | 120,000 ms | Import request timeout; hard cap 600,000 ms |
| `FLOWDOC_MAX_ENTRIES` | 600 | ZIP entry cap |
| `FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES` | 250 MiB | ZIP aggregate uncompressed cap; hard cap 500 MiB |
| `FLOWDOC_MAX_ENTRY_BYTES` | 100 MiB | Single-entry uncompressed cap |
| `FLOWDOC_MAX_DOCUMENT_BYTES` | 20 MiB | `document.json` cap |
| `FLOWDOC_MAX_MANIFEST_BYTES` | 256 KiB | `manifest.json` cap |
| `FLOWDOC_MAX_COMMENTS_BYTES` | 20 MiB | `comments.json` cap |
| `FLOWDOC_MAX_HISTORY_BYTES` | 100 MiB | `history.json` cap |
| `FLOWDOC_MAX_ASSETS` | 200 | Archive asset cap |
| `FLOWDOC_MAX_COMMENT_THREADS` / `FLOWDOC_MAX_REPLIES_PER_THREAD` | 2,000 / 100 | Comment caps |
| `FLOWDOC_MAX_COMPRESSION_RATIO` | 200 | ZIP compression bomb guard |

`FLOWDOC_EXPORT_MAX_BYTES` does not depend on `FLOWDOC_MAX_BYTES`: an export can
be larger than the import cap. The server estimates export size from metadata
before decrypting assets and checks the final in-memory ZIP before responding.

**Known D3 limitation:** exports are built in memory, not streamed. An
image-heavy document above `FLOWDOC_EXPORT_MAX_BYTES` is **not backup-able** via
FlowDoc until streaming export lands. Retry history-heavy failures with
`includeHistory=false`; do not silently raise production ceilings without a
memory/load review. History deeper than the configured version cap is
truncated to the latest versions with `historyTruncated` and a warning rather
than failing.

## Routine export / backup

1. Confirm the caller has `owner` on the source document for `archive`, or
   `read` for `content`.
2. Export with `profile=archive&includeHistory=false` for a current-state
   backup. Add `includeHistory=true` only when version history is required and
   its larger size/retention impact is accepted.
3. Check HTTP 200 and the `X-FlowDoc-*` headers. Store the download directly in
   approved access-controlled, encrypted storage; do not place it in a shared
   web root, ticket, chat, or unencrypted temporary directory.
4. Record archive SHA-256, source document/revision, export time, and retention
   owner in the organization's backup inventory. Do not log archive contents.
5. Restore-test into an isolated bucket/deployment at least quarterly. Database
   and OpenBao/key-material backups remain necessary for full-platform disaster
   recovery; FlowDoc is the document-level portability workflow.

For a disposable, local verification, run the server with `AUTH_MODE=dev` and:

```bash
COLLAB_API_URL=http://127.0.0.1:3000 AUTH_MODE=dev npm run smoke:flowdoc
```

The smoke creates and deletes local documents, checks both profiles and a
round-trip, verifies image bytes and block ids, and confirms checksum tampering
returns 422 without creating a destination. `COLLAB_API_TOKEN` is optional only
with `AUTH_MODE=dev`. Non-local URLs are refused unless
`FLOWDOC_SMOKE_ALLOW_REMOTE=1`; use that override only for a verified disposable
environment. Never point this destructive smoke at production.

The **quarterly restore drill** is the following exact command against a
disposable `AUTH_MODE=dev` server and storage stack:

```bash
COLLAB_API_URL=http://127.0.0.1:3000 AUTH_MODE=dev node scripts/flowdoc-smoke.mjs --drill
```

It creates content, a text comment, and a real PNG; exports an archive; deletes
and confirms the absence of the source; imports the archive; and verifies a new
document id, block ids, exact comment quote/body, and image bytes. It deletes
created documents during cleanup. The drill consumes the dev actor's import and
export quota and leaves transfer/import audit rows, so use a disposable database
and record the run date, elapsed restore time, result, and any data-loss window.

## Restore with document-id rotation (D5)

v1 never overwrites an existing document. Restoring creates a new document id,
asset ids, comment-thread ids, and reply ids; block ids survive and references
are remapped.

1. Choose an empty destination bucket/key and an importer with bucket/prefix
   `write` (not a `doc`-scoped token).
2. Delete the old document or move it aside to a non-conflicting key. Preserve
   any required evidence/audit metadata first; do not delete audit rows.
3. Import the archive with `mode=new`, the destination `key`, and the desired
   `title`. Use `includeHistory=true` only when restoring archived history.
4. Expect a **new document id**, even at the old key. Verify the returned 201,
   warnings, comments/assets, and the restored document contents. An idempotent
   retry may return the already-created document instead.
5. Re-issue bookmarks and any JWTs with a `doc` claim. Existing document-bound
   tokens still name the old id and must not be reused. Reconnect editors to the
   new id. Bucket/prefix-only tokens still follow their normal scope rules.
6. Only after verification, retire the moved-aside old copy according to the
   organization's retention policy.

A live in-place `replace` flow (same key, new id, closing live connections) is
planned for v1.1 and is not available in this release.

## Idempotency and quotas (D7)

For automation, send a unique `Idempotency-Key` of 1–128 characters from
`A-Z`, `a-z`, digits, `.`, `_`, `:`, or `-`. Within one actor, the same key +
archive + destination replays a completed import. Reusing a key for different
bytes/destination or while an import is in progress returns 409; a failed row
can be retried after its cleanup finishes. `X-Request-Id` uses the same safe
character set for audit correlation.

The rolling per-actor quotas are:

- **10 imports/hour**
- **30 exports/hour**

Exceeding a quota returns **429 `RateLimited` with `Retry-After`** in seconds.
Wait for that interval; do not retry in a tight loop. Concurrency saturation
can instead return 503 `ServiceUnavailable` with `Retry-After`.

Verify both boundaries against a disposable local dev server with:

```bash
COLLAB_API_URL=http://127.0.0.1:3000 AUTH_MODE=dev node scripts/flowdoc-quota-smoke.mjs
```

The quota smoke requires 30 successful exports and a 429 on the 31st, followed
by 10 successful imports and a 429 on the 11th; both denials must include
`Retry-After`. It uses a unique named dev actor, isolating the check from other
`dev-user` activity. It deletes created documents but consumes the test actor's
hourly quotas and leaves audit/import rows. Use a disposable database. Non-local
URLs are refused unless `FLOWDOC_SMOKE_ALLOW_REMOTE=1` is explicitly set for a
verified disposable environment.

Initial recovery objectives are **RPO 24 hours** and **RTO 4 hours**. Run a
document-level restore drill **at least quarterly**, record the actual restore
time and data-loss window, and page/escalate when objectives are missed. Revisit
quotas and RPO/RTO targets after load testing; they are initial release targets,
not measured guarantees.

## Failed imports, staging, and cleanup

Import is staged before publication:

1. A row is inserted into `flowdoc_imports` (`staging`).
2. The new document is written under the reserved, hidden
   `__flowdoc_staging__/` key namespace. Assets, comments, and history reference
   that hidden document.
3. After all writes succeed, one activation transaction publishes the final
   bucket/key and changes the import row to `ready`.
4. A failure before activation removes tracked assets and the hidden document,
   marks the row `failed`, and writes an audit outcome. A failed import is never
   exposed as a normal document.

The janitor runs at startup and every 15 minutes. It claims `staging` rows
older than **60 minutes**, marks them failed with `StaleImportSwept`, and cleans
their artifacts. It also retries cleanup for failed rows that still have a
`document_id`. The 60-minute staleness window exceeds the 10-minute hard request
timeout so a live request is not treated as abandoned.

If cleanup appears stuck:

1. Do not create replacement rows manually and do not reuse the key while the
   old attempt is unresolved. Retry the import after the next sweep; with an
   idempotency key, a failed attempt is adopted only after prior cleanup can be
   completed safely.
2. Inspect `flowdoc_imports` by id/actor/idempotency key for `status`,
   `document_id`, `error_code`, and `updated_at`. Inspect `flowdoc_transfers` by
   request/document/object and actor for the failure/denial timeline. Never
   print archive/document bodies into tickets or logs.
3. Check server warnings and object-storage/Postgres health. Hidden rows never
   appear in normal document APIs/listings; query them explicitly by the exact
   reserved key prefix when manual inspection is necessary.
4. If automatic cleanup still cannot finish, use the service's established
   asset deletion/crypto-shredding path for that staged document, verify every
   asset row/object is gone, then delete the hidden document. Only after verified
   cleanup may the failed import row's `document_id` be cleared. Preserve the
   import and audit records for investigation.
5. Escalate repeated stuck rows or any suspected visible partial import as an
   incident. Do not manually change `ready` to `failed` or delete a published
   document as a "cleanup" shortcut.

## Audit, retention, and alerts (D6)

Every import/export success, failure, and denial is represented in
`flowdoc_transfers` (subject to the logged failure-of-audit-write behavior), with
actor, direction, status, error code, object location, profile/history options,
source revision, archive SHA-256, byte size, warnings, request id, and timestamp.

The approved default audit retention is **365 days**. The pruning job deletes
only expired `flowdoc_transfers` rows in batches of 1,000; it never deletes
`flowdoc_imports` rows and performs no runtime DDL. `DATABASE_URL` must be
exported in the shell; this standalone script does not load `.env`:

```bash
export DATABASE_URL='postgres://…'
```

First run the dry-run to count candidates without deleting:

```bash
FLOWDOC_AUDIT_RETENTION_DAYS=365 node scripts/flowdoc-prune-audit.mjs --dry-run
```

After reviewing that count and confirming no incident requires the evidence,
run the authorized deletion:

```bash
FLOWDOC_AUDIT_RETENTION_DAYS=365 node scripts/flowdoc-prune-audit.mjs
```

Schedule the real command **daily during the database's off-peak window** using
the platform's existing authorized job runner, with overlap prevention and its
normal failure notification. No scheduler is installed by this repository. The
script exits non-zero on database errors. Migration 0006 indexes the
`flowdoc_transfers.created_at` cutoff, but the first large backlog prune may
still be slow and IO-heavy even with the index: review the dry-run, run it
off-peak, and monitor database IO. Keep audit access restricted, review
dry-run/deleted counts, and never run pruning during an incident.

**D6 TODO — alert destination unconfigured:** before production, the service
owner must provide the exact alert system/service name and routing target,
authentication secret reference (not a secret in this runbook), and desired
severity/escalation policy. No alert channel is configured here. Once those
details are supplied, route repeated transfer failures, repeated denials,
pruning failures, and stuck staging cleanup to that destination. Do not infer a
channel from this document.

Example investigation filters (read-only; adapt credentials to local policy):

```sql
SELECT created_at, direction, status, error_code, actor_id,
       document_id, bucket, key, request_id
FROM flowdoc_transfers
WHERE created_at >= now() - interval '24 hours'
ORDER BY created_at DESC;

SELECT id, actor_id, bucket, key, document_id, status, error_code, updated_at
FROM flowdoc_imports
WHERE status <> 'ready'
ORDER BY updated_at DESC;
```

## Rollback / roll-forward during an incident

1. Stop new transfers by disabling the FlowDoc routes at the deployment/API
   gateway, or stop the server if route-level disabling is unavailable. Do not
   delete audit rows or unpublished evidence.
2. Revert the application deploy if the release caused the incident. Preserve
   logs and staging/audit state first.
3. Migration **0004 is additive**: it introduces FlowDoc transfer/import tables
   and indexes without changing existing document content. The normal response
   is application rollback or forward-fix, not destructive table removal.
4. Let the compatible janitor clean abandoned staging artifacts after the
   database/storage fault is resolved, then verify no failed row still retains
   a `document_id`.
5. Roll forward with a reviewed fix when validation or rollback logic itself is
   defective. Re-run `npm run smoke:flowdoc` only against a disposable stack,
   then perform an isolated restore drill before reopening production traffic.

## Verifying the Postgres contract locally

`packages/server/src/flowdoc/postgres.integration.test.ts` runs the FlowDoc
schema, staging visibility, audit, staging lifecycle, and persistence helpers
against a real Postgres. It is gated on `TEST_DATABASE_URL` (trimmed; a
whitespace-only value counts as unset) and skips (with the rest of the suite
unaffected) when that variable is unset; CI starts a disposable container and
applies the migrations first (`scripts/ci.mjs`).

**Point `TEST_DATABASE_URL` only at a disposable database.** Never at a
development, staging, or shared database: the suite creates and deletes its
own uniquely named rows, but it is not a safe tenant of a database anyone
cares about.

Local recipe against a disposable container (no persisted data):

```sh
docker compose -p lexical-pg-tests --profile e2e up -d --wait db-e2e
export TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/lexical
export DATABASE_URL="$TEST_DATABASE_URL"   # used by npm run db:migrate
npm run db:migrate
npm test -w @lexical-collab/server -- src/flowdoc/postgres.integration.test.ts
docker compose -p lexical-pg-tests --profile e2e down -v --remove-orphans
```

Every test creates uniquely named buckets, documents, actors, and import/audit
rows and removes them in `finally`; shared tables are never truncated. Inside
the suite `DATABASE_URL` is forced to `TEST_DATABASE_URL`, so a development
`.env` can never point the tests at the wrong database. The janitor test
passes `importIds` to `sweepStaleImports` so the sweep claims and cleans only
its own fixture rows — including a deliberately unrelated stale row it
asserts is left untouched — so the suite stays isolated even on a test
database shared with other rows. Production sweeps omit the option and remain
global.

## Publishing FlowDoc templates

Template publishing is an ops action (CLI or the authorized HTTP authoring
route). Publish the
reviewed manifest with `npm run templates:publish -- <manifest.json> --scope bucket --bucket <bucket>` (or `--scope deployment` for a shared
template), then verify `GET /api/templates?bucket=<bucket>` returns the pinned
version for that bucket. A published `template_id@version` is immutable: fix a
mistake by publishing a new SemVer version. Documents pin the version they were
created from, so do not edit migration rows or delete a bucket that still owns
templates; the FK is `ON DELETE RESTRICT` and the API returns
`409 BucketNotEmpty`.
