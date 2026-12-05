# FlowDoc format pre-implementation review

**Date:** 2026-12-05
**Scope:** `.flowdoc` `content`/`archive` profiles, HTTP and MCP import/export,
storage, audit, and authorization.
**Reviewers:** CTPO (product and architecture), CISO (security and data
protection).
**Verdict:** The format and scope are sound. The plan is **not ready to
implement as written**; it has two delivery-critical defects and several
security and operational gaps. The resolutions below are binding on the
implementation plan.

## Delivery-critical defects

1. **Runtime DDL contradicts ADR 0019.** Task 10 creates
   `flowdoc_transfers` from `ensureFlowdocAuditSchema()` in `db.ts`. All
   schema lives in `migrations/`, and production runtime roles must not need
   DDL privileges. Replace it with `migrations/0004_flowdoc_transfers.sql`.
2. **The MCP tool count is wrong.** The server has 15 tools today; adding
   `export_flowdoc` and `import_flowdoc` makes **17**. The spec says 16 and the
   plan says "14 to 16". Update every count and add smoke invocations for both
   new tools.

## Accepted review resolutions

These are CTPO/CISO decisions; implement them without further sign-off.

### Audit and schema

- Add `flowdoc_transfers` in a versioned migration, not at runtime.
- Record **every attempt**, including denied, malformed, oversized, and failed
  transfers, not only successful ones.
- Store `request_id`, actor id, direction, profile, bucket, key, document id,
  status, error code, archive SHA-256, byte count, and timestamps. Never store
  archive contents, DEKs, wrapped keys, or comment bodies.
- Failed-cleanup and orphaned-staging records must be queryable and alertable.

### Import atomicity

- A document is not visible to lookup, REST, export, or Hocuspocus until its
  import reaches `ready`.
- Use a staging record (for example `flowdoc_imports`) with
  `staging | ready | failed`, an idempotency key, and the archive hash.
- Reserve the destination key and document id first; stage object storage
  under temporary keys; commit metadata in one transaction; activate last.
- A startup janitor and a scheduled sweep must clean failed or abandoned
  staging rows and objects.
- Best-effort compensation is not enough; the spec must not claim crash-safe
  atomicity without the staging lifecycle.

### Export consistency

- Flush only the target document's pending history, not every document's.
- Read document, comments, assets, and history in a repeatable-read
  transaction, and fetch `maxHistoryVersions + 1` so an over-cap history is
  detected rather than silently truncated.
- Revalidate the document's bucket/key and token scope before releasing the
  ZIP. A concurrent move returns `409 DocumentMoved`, not a mixed-location
  archive.
- Preflight the estimated export size from metadata before decrypting and
  building the ZIP.

### Resource limits

- Add `FLOWDOC_IMPORT_CONCURRENCY` (default 1) and
  `FLOWDOC_EXPORT_CONCURRENCY` (default 2) with bounded queues.
- Return `429`/`503` with `Retry-After` when the queue is full.
- Process ZIP entries and assets sequentially; do not retain raw and processed
  copies of every asset at once.
- Add aggregate caps across the current document and all included history:
  nodes, warnings, images, pixels, decrypted bytes, and wall-clock deadlines.
- Keep a measured RSS budget in the plan and test near-cap imports/exports at
  the configured concurrency.

### ZIP and multipart

- Validate the central directory and the allowed entry set before inflating
  data; skip or reject unexpected entries without decompression.
- Reject symlinks, devices, FIFOs, sockets, duplicate entries, absolute and
  backslash paths, NULs, Unicode-normalized traversal, encrypted entries, and
  unsupported compression methods.
- Enforce actual inflated bytes, not only declared sizes, and close every
  stream on every error path.
- Use `multer@^2`; add per-field and aggregate field limits, total request-size
  enforcement independent of `Content-Length`, request timeouts, and
  abort/disconnect cleanup.
- Reject unauthorized or out-of-prefix imports before consuming the body.

### Content safety

- Define strict schemas for every supported node, including child types,
  required fields, scalar/array/string limits, and a CSS property/value
  allowlist.
- Canonicalize URLs and reject obfuscated schemes. Comments, history summaries,
  and plain-text fields stay plain text; sanitize at render time, not only at
  import.
- Unknown optional features and unknown `$` state import with a warning and
  stay inert; renderers must not interpret unknown state.
- Import/export performs no host-anchor fetch. Anchor refs stay opaque and are
  never resolved by this service.

### Authorization and identity

- Export `content` requires document `read`; import requires bucket/prefix
  `write` with no `doc` claim.
- Content import rejects service and admin tokens; the non-production dev
  wildcard is the only exception.
- Imported actor ids and timestamps are provenance, not trusted identity. They
  are never used for authorization, mentions, or security audit identity.
- `flowdoc_transfers` is the security audit record; imported history attribution
  is labeled as imported/unverified.

### Idempotency and conflicts

- Automated/MCP imports require an `Idempotency-Key`; HTTP imports accept one.
- Bind the key to actor, bucket, key, and archive SHA-256. A replay returns the
  same document; the same key with different bytes returns `409`.
- Explicit-key races return `409 KeyAlreadyExists` with no partial visibility.

### Error contract

- Out-of-scope or missing export id: `404 NoSuchKey` (not `NoSuchDocument`).
- Non-ZIP upload: `400 InvalidZip`; reserve `415` for image MIME.
- Corrupt/unavailable internal state: `500`, not `409 StateUnavailable`.
- Concurrent move: `409 DocumentMoved`.
- Add `400 InvalidMultipart` for malformed multipart requests.
- Keep the existing `403`/`404` anti-enumeration behavior.

### MCP and local files

- MCP temp directories are `0700`, files `0600`, deleted after use.
- Open with no-follow semantics, verify a regular file with `fstat`, read from
  that descriptor, enforce the cap, and use no-follow atomic overwrite.
- Do not log archive contents or sensitive temporary paths.

### Tests and operations

- Add the security acceptance corpus: traversal, bombs, duplicate entries,
  non-regular files, false sizes, truncated ZIPs, MIME spoofing, image bombs,
  stored XSS/SSRF payloads, and malformed multipart.
- Add failure injection after every write and a restart test proving no
  non-ready document is visible.
- Add authz matrix tests for every role, profile, history flag, `doc` claim,
  service token, wrong bucket/prefix, and cross-document reference.
- Add history boundary (200 vs 201), concurrent move/export, idempotency race,
  and plaintext-header/file-permission tests.
- Add a `smoke:flowdoc` CI job or Playwright coverage; the current plan's E2E
  promise is not wired into CI.
- Add an operator runbook: plaintext egress warning, env knobs, restore with id
  rotation, failed-import cleanup, and rollback.

## Approved product/security decisions

The product owner approved D1–D7 on 2026-12-05. These resolutions are binding
on the implementation plan, like the accepted resolutions above.

| ID | Decision | Approved resolution | Impact if wrong |
|---|---|---|---|
| D1 | Who may export `archive` (comments, assets, optional history) | **Approved:** `archive` and history export require the document `owner`; `content` export requires `read`. This is the v1 authorization model — a deliberate privacy gate on comment, asset, and history egress | Viewers can bulk-export comment PII; changing later is a breaking API change |
| D2 | Accept plaintext archives in v1 | **Approved:** accept with audit, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Content-Disposition: attachment`, and a documented DLP warning. Encrypted `.flowdoc` archives are a later addition | Confidentiality risk if users treat archives as safe by default |
| D3 | Export size ceiling | **Approved:** separate `FLOWDOC_EXPORT_MAX_BYTES`, default 250 MiB (262,144,000 bytes), independent of the 100 MiB import cap. Preflight before decrypt/build; a 413 names the env knob. Image-heavy documents above the ceiling are not backup-able until streaming export lands | Image-heavy documents may not be backup-able at defaults |
| D4 | History >200 versions | **Approved:** export the latest 200 versions with `historyTruncated: true` and a warning; `includeHistory=false` always works. Do not fail the whole export and do not truncate silently | Backup may omit older versions; failing hard makes long-lived docs unexportable |
| D5 | Restore in place | **Approved:** accept document-id rotation on restore in v1. Add `replace` (same key, new id, closes connections like move) to the v1.1 roadmap | DR restore changes document id and invalidates `doc`-claim tokens/bookmarks |
| D6 | Audit retention and alert destination | **Approved:** audit retention default 365 days; the alert destination is the existing operations/on-call channel once configured. Recorded as an operational TODO, not a code task | Audit evidence may expire or alerts go nowhere |
| D7 | Per-actor quotas and RPO/RTO | **Approved:** initial quotas import 10/hour/actor and export 30/hour/actor; RPO 24h, RTO 4h; revisit after load testing. Recorded in the runbook/acceptance sections | Resource abuse or untested recovery |

## Task-level deltas

| Task | Delta |
|---|---|
| 1 | Add the new error codes and limit constants; no runtime DDL. |
| 2 | Validate central directory before inflation; reject non-regular entries and duplicates; enforce actual bytes. |
| 4 | Add strict node schemas and CSS/URL allowlists. |
| 5 | Add history truncation flag and imported-attribution labeling. |
| 10 | Replace runtime DDL with `migrations/0004_flowdoc_transfers.sql`; add `flowdoc_imports` staging. |
| 11 | Add repeatable-read snapshot, per-document history flush, preflight size, and scope revalidation. |
| 12 | Add staging lifecycle, janitor, idempotency, and failure-path audit. |
| 13 | Add concurrency gates, multipart limits, `no-store`/attachment headers, and error-code alignment. |
| 14 | Update MCP count to 17; add both tools to smoke; secure temp-file handling. |
| 15 | Add the operator runbook, CI smoke/Playwright, and the security corpus. |

## Release gates

- Migration applies on an empty database; `db:migrate:status` is clean; no
  runtime DDL.
- Archive round-trip preserves content, block ids, comments, anchors, images,
  and history; `content` strips comments and excludes history.
- Tampered, malformed, bomb, and unauthorized uploads leave no rows or objects.
- Concurrent imports to one key produce exactly one document and one 409.
- Every attempt, success or failure, has an audit row.
- Near-cap import/export runs within the stated RSS and concurrency budget.
- MCP count is 17 everywhere; docs, OpenAPI, and smoke are current.
- Operator runbook covers plaintext, restore id rotation, cleanup, and
  rollback.

## References

- `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`
- `docs/superpowers/plans/2026-12-05-flowdoc-format.md`
- `docs/adr/0017-flowdoc-import-export.md`
- `docs/adr/0019-versioned-migrations.md`
- `docs/SECURITY.md`
- `docs/API.md`
