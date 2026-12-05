# Buckets, keys, and path-scoped access

**Status:** proposed
**Date:** 2026-12-05
**Supersedes:** the single `documents.path` sketch discussed earlier; the
security model is the same, but the address is split into S3-style
`bucket` + `key`.

## Intent

Documents currently live in one flat global list. Any holder of the collection
service token can list every document, and a document token grants access to
one document with no notion of where that document lives.

We want S3-like ergonomics — buckets, keys, prefixes, delimiter browsing — and
a real security boundary: a token is valid only for one bucket and one prefix
inside it, and every document route and Hocuspocus connection must verify the
document's current address against that scope.

## Goals

- Documents have a stable identity (`id`) and a human/API address
  (`bucket` + `key`), e.g. `acme/contracts/2026/msa`.
- A token carries a bucket, a prefix, and a role. Listing, creating, reading,
  editing, commenting, moving, and collaborating are all confined to that
  scope.
- Listing follows the S3 mental model: `prefix`, `delimiter`, `max-keys`,
  `continuation-token`, `commonPrefixes`, lexicographic key order.
- Moving a document is an explicit, audited, two-sided operation: the token
  must cover both the source and the destination.
- Existing documents, the web sandbox, the MCP server, OpenAPI, and the
  embedding guide keep working with a clear migration path.

## Non-goals / anti-goals

- **Not** an S3-compatible wire protocol. No XML, SigV4, presigned URLs, or
  `x-amz-*` signing. This is a JSON REST API authenticated with JWTs.
- **Not** object-store semantics for document state. A document is a
  collaborative CRDT with history, comments, assets, and live connections, not
  an immutable blob. `PUT` does not overwrite; create at an existing key is a
  conflict.
- **Not** global bucket names, regions, or cross-tenant namespace collisions.
  Bucket names are unique inside this deployment.
- **Not** per-key ACLs, public buckets, or anonymous access.
- **Not** S3 object versioning. Our version history is collaborative history,
  not object versions.
- **Not** empty real folders. `commonPrefixes` are derived; no folder rows.
- **Not** multi-bucket tokens in v1. One token covers one bucket. A token that
  spans buckets is approach C, deferred.

## Current state

- `documents` is flat: `id, title, state, created_at, updated_at`.
- `GET/POST /api/documents` uses `requireCollectionAccess`, which in JWT mode
  checks one all-or-nothing `AUTH_SERVICE_TOKEN`.
- Document access uses `requireDocumentAccess` (`doc` + `role` claims). All 26
  document routes go through it, including comments, assets, history, and
  translations.
- Hocuspocus `authenticateConnection` requires `claims.documentId ===
  documentName`, then `authorizeCollaborationConnection` checks existence and
  sets read-only mode from the role.
- The MCP server is a thin REST client. Its `COLLAB_API_TOKEN` is currently a
  service token, so `list_documents` sees everything.

## Approaches considered

**A. Flat buckets.** `documents.bucket` + token `bucket`; exact match. Simple,
but no hierarchy, no prefix browsing, and multiple buckets need multiple
tokens or host aggregation.

**B. Bucket + key with a prefix scope — chosen.** `documents.bucket` and
`documents.key`; token claims `bucket`, `prefix`, `role`, optional `doc`.
Containment is `key.startsWith(prefix)` with a folder-boundary prefix. This is
S3's model: a bucket is a namespace and "folders" are prefixes.

**C. Multi-scope grants.** `scopes: [{bucket, prefix, role}]` with per-scope
roles and most-specific-wins resolution. Useful later for dashboards that span
buckets; deferred because it complicates role resolution and move authority.

## Address model

- `id` is the stable UUID used by Hocuspocus rooms, comments, assets, history,
  links, and the API. It never changes.
- `bucket` is the security namespace. It is a single segment with S3-like
  naming: 3–63 characters, lowercase `[a-z0-9-]`, starts and ends with an
  alphanumeric, no dots.
- `key` is the document's address inside the bucket. It may contain `/`
  separators, which are prefixes, not directories. Keys are UTF-8, normalized
  to NFC, with no control characters, no leading/trailing `/`, no empty
  segments, no `.` or `..` segments, and at most 1024 bytes.
- `address` is the display form `bucket/key`. It is not an API path parameter;
  keys are passed in JSON bodies or query parameters so slashes and Unicode do
  not need path wildcards.
- `key` is mutable. Unlike S3, renaming is an atomic metadata update, not
  copy-and-delete. Old addresses stop resolving; the id still works.
- `UNIQUE (bucket, key)` is enforced. Two documents cannot share an address.

## Token model

One JWT shape covers both collection and document access:

```json
{
  "iss": "https://app.example",
  "aud": "lexical-collab",
  "sub": "user_123",
  "name": "Ada Lovelace",
  "color": "#2563eb",
  "bucket": "acme",
  "prefix": "contracts/",
  "role": "editor",
  "doc": "11111111-1111-4111-8111-111111111111"
}
```

- `bucket` is required in JWT mode.
- `prefix` is `""` (whole bucket) or ends with `/`. It is a folder-boundary
  scope, not a raw string prefix, so `/contracts/` never matches
  `/contracts-secret/`.
- `role` is the existing `viewer | commenter | editor | owner` and applies to
  every document in the scope. It still governs document capabilities exactly
  as today.
- `doc` is optional. When present, it narrows the token to one document. A
  document token cannot list or create.
- The host backend mints these tokens. No request header, query parameter, or
  body field can widen the scope.
- `AUTH_SERVICE_TOKEN` remains the system/admin credential for bucket
  administration and cross-bucket moves. It is **not** accepted by document
  content routes or Hocuspocus; it cannot read or edit document state, which
  preserves today's least-privilege behaviour. It must stay server-side.
- Dev mode without a token is an owner wildcard on every route, including
  Hocuspocus. That is the local sandbox only; it is forbidden in production.
- `POST /api/dev/token` (dev only) mints either a document token
  (`{documentId, role}`; the server adds the document's bucket and prefix) or a
  scope token (`{bucket, prefix?, role}`). Sending both targets is a 400. This
  is how the sandbox and E2E get two independent bucket tokens.
- Tokens without `bucket`/`prefix` fail closed in JWT mode. There is no
  compatibility window that treats them as global.

## Authorization

### Containment

```
inScope(scope, doc):
  scope.bucket === doc.bucket
  && (scope.prefix === '' || doc.key.startsWith(scope.prefix))
  && (scope.doc === undefined || scope.doc === doc.id)
```

`requireDocumentAccess` becomes: verify the token, load the document's
`bucket` and `key`, reject if out of scope, then apply the capability check.
Out-of-scope document ids return **404**, not 403, so a token cannot probe
which ids exist in another bucket. This single change covers all 26 document
routes.

### Listing

- A list requires a scope token with `read` and **no `doc` claim**.
- `GET /api/buckets/:bucket/documents` requires `bucket === scope.bucket`.
- The optional `prefix` filter must itself be inside `scope.prefix`; a request
  for a broader or different prefix is **403**.
- Results are filtered by bucket and prefix in SQL; the scope is never applied
  after the fact in the UI.
- If the token has no bucket claim (legacy), the request fails closed.

### Create

- Requires a scope token with `write` and no `doc` claim.
- `bucket === scope.bucket`.
- The requested key must be inside `scope.prefix`.
- A missing key is generated from the title as
  `prefix + slug(title)`, with `-2`, `-3`, … on collision.
- Creating at an existing key returns **409 `KeyAlreadyExists`**. It never
  overwrites.

### Lookup

`GET /api/buckets/:bucket/documents/lookup?key=…` resolves metadata by address.
It requires a scope token with `read` and no `doc` claim, applies the same
`inScope` check to the resolved key, and returns **404 `NoSuchKey`** for a key
that is missing or outside the token prefix. It never reports whether a key
exists outside the caller's scope.

### Move

`POST /api/documents/:id/move` with `{bucket?, key?}`.

- Requires `owner` capability on the document (the source check already ran).
- Requires a scope token with no `doc` claim.
- The token scope must contain **both** the source address and the destination
  address. Within a bucket, a prefix that is a common ancestor of both can
  move; crossing that prefix needs a wider token. Crossing buckets needs the
  admin/service token.
- Destination `(bucket, key)` must be free, otherwise **409
  `KeyAlreadyExists`**.
- The update and its audit row happen in one transaction, with
  `WHERE id = $1 AND bucket = $2 AND key = $3` so a concurrent move cannot be
  silently overwritten.
- After a move, Hocuspocus closes **all** live connections for that document
  via `server.closeConnections(id)`. The public API does not expose per-socket
  scope inspection, and closing all is the fail-safe choice; clients reconnect
  and re-authenticate against the new address. Renames are rare, so the brief
  interruption is acceptable.
- Audit: `document_moves(document_id, from_bucket, from_key, to_bucket,
  to_key, actor_id, actor_name, created_at)`.

### Hocuspocus

`authenticateConnection` currently requires the `doc` claim to equal the room.
It changes to accept either an exact `doc` or a scope token whose bucket and
prefix contain the document's current address. `authorizeCollaborationConnection`
loads `{bucket, key}` and applies the same containment rule before allowing the
connection. Read-only mode still comes from the role. The room name remains the
document UUID, so moves do not break the collaboration room.

## Data model

```sql
CREATE TABLE IF NOT EXISTS buckets (
  name         text PRIMARY KEY,
  display_name text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text
);

INSERT INTO buckets (name) VALUES ('default')
ON CONFLICT (name) DO NOTHING;

ALTER TABLE documents ADD COLUMN IF NOT EXISTS bucket text NOT NULL DEFAULT 'default';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS key text;

UPDATE documents SET key = id WHERE key IS NULL;
ALTER TABLE documents ALTER COLUMN key SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS documents_bucket_key_idx
  ON documents (bucket, key);
CREATE INDEX IF NOT EXISTS documents_bucket_key_pattern_idx
  ON documents (bucket, key text_pattern_ops);
CREATE INDEX IF NOT EXISTS documents_bucket_updated_idx
  ON documents (bucket, updated_at DESC);
```

A foreign key from `documents.bucket` to `buckets.name` is desirable. It is
added with an idempotent `DO` block because `ADD CONSTRAINT IF NOT EXISTS` is
not available on all supported Postgres versions.

Existing documents backfill to `default/<id>`. A later optional CLI can
slugify those keys; it is not required for correctness.

Buckets are created by an admin/service token, not by end users. Deleting a
bucket requires it to be empty and is forbidden for `default`. Bucket rename
is not supported.

## API surface

Canonical routes:

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/buckets` | Buckets visible to the token |
| POST | `/api/buckets` | Create a bucket (admin/service) |
| GET | `/api/buckets/:bucket` | Bucket metadata |
| DELETE | `/api/buckets/:bucket` | Delete an empty bucket (admin/service) |
| GET | `/api/buckets/:bucket/documents` | List with `prefix`, `delimiter`, `max-keys`, `continuation-token`, `sort` |
| POST | `/api/buckets/:bucket/documents` | Create `{key?, title?}` |
| GET | `/api/buckets/:bucket/documents/lookup?key=…` | Resolve metadata by key |
| GET | `/api/documents/:id` | Existing document routes; responses now include `bucket`, `key`, `address` |
| PATCH | `/api/documents/:id` | Rename title |
| POST | `/api/documents/:id/move` | Move/rename with two-sided scope |
| DELETE | `/api/documents/:id` | Delete (owner) |

`GET /api/documents` and `POST /api/documents` remain as deprecated aliases.
A scope token uses its own bucket; the service token or dev wildcard uses
`default` unless `?bucket=` is supplied. They apply the same scope and never
cross a bucket boundary on their own. They will be removed after the web app
and MCP move to the bucket routes.

### Client discovery

`GET /api/buckets` is the discovery route. The sandbox picks the visible bucket
(or `default` for the dev wildcard). MCP adds `COLLAB_BUCKET`; if it is unset
and exactly one bucket is visible, MCP uses that, otherwise `bucket` is
required on bucket-scoped tools. Canonical routes always embed `:bucket`.

### List response

```json
{
  "bucket": "acme",
  "prefix": "contracts/",
  "delimiter": "/",
  "maxKeys": 100,
  "isTruncated": true,
  "nextContinuationToken": "eyJrIjoiY29udHJhY3RzLzIwMjYv...",
  "documents": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "bucket": "acme",
      "key": "contracts/msa",
      "address": "acme/contracts/msa",
      "title": "Master services agreement",
      "createdAt": "2026-12-05T00:00:00.000Z",
      "updatedAt": "2026-12-05T01:00:00.000Z"
    }
  ],
  "commonPrefixes": ["contracts/2025/", "contracts/2026/"]
}
```

- `max-keys`: 1–1000, default 100. One `commonPrefix` counts as one key.
- `delimiter`: omitted or `/`. No other delimiter in v1.
- `sort`: `key` (default, lexicographic, S3-like) or `updated` (flat recent
  list; ignores `delimiter`).
- The continuation token is an opaque base64url value bound to the bucket,
  prefix, delimiter, and sort order. It is validated, not trusted.
- `head`-style existence checks use the `lookup` route; a true HTTP `HEAD`
  can be added later.

### Errors

Error bodies gain an optional `code`:

| Status | Code | When |
| --- | --- | --- |
| 403 | `AccessDenied` | List/create/move outside the token scope |
| 404 | `NoSuchBucket` | Unknown bucket |
| 404 | `NoSuchKey` | Unknown key or out-of-scope document id |
| 409 | `KeyAlreadyExists` | Create or move destination collision |
| 409 | `BucketNotEmpty` | Deleting a non-empty bucket |
| 409 | `BucketAlreadyExists` | Creating a duplicate bucket |
| 400 | `InvalidBucketName` / `InvalidKey` | Validation failure |

Out-of-scope document ids are `404 NoSuchKey` rather than `403` to avoid
cross-bucket enumeration. Explicit list/create/move requests outside the
scope are `403`.

## Listing algorithm

For `sort=key`:

1. The effective prefix is `prefix ?? scope.prefix`. It must start with
   `scope.prefix`, otherwise the request is 403. Omitting `prefix` lists the
   token's prefix, not the whole bucket.
2. Read raw keys in batches with a keyset scan:
   `bucket = $bucket AND key LIKE $escapedPrefix ORDER BY key ASC LIMIT $batch`,
   resuming with `key > $lastScannedKey`.
3. Roll keys into results. With a delimiter, a key whose remainder contains the
   delimiter contributes one `commonPrefix` (deduplicated, children skipped).
   Each document and each distinct common prefix counts as one key toward
   `maxKeys`. Continue scanning batches until `maxKeys` is reached or the scan
   is exhausted.
4. `continuation-token` encodes the last **raw key scanned**, bound to the
   bucket, prefix, delimiter, and sort order. Resuming at `key > lastScannedKey`
   never re-emits a common prefix or splits its children. The token is
   base64url JSON, validated, and rejected if the binding does not match.
5. `isTruncated` is true only when at least one further result exists after the
   emitted page.
6. Keys outside the scope are skipped defensively, even though SQL already
   filtered.

For `sort=updated`: keyset paginate on `(updated_at DESC, id DESC)` and do not
return `commonPrefixes`. The continuation token carries the last
`(updated_at, id)`.

Prefix filters are escaped (`\`, `%`, `_`) and backed by a `text_pattern_ops`
index. A prefix is a filter, not a security boundary; the token scope is the
boundary.

## Migration and rollout

1. Add `buckets`, `bucket`, `key`, indexes, and backfill.
2. Seed `default`; existing documents become `default/<id>`.
3. Extend `signDevToken` to include the document's bucket and prefix.
4. Update `requireDocumentAccess`, `authenticateConnection`, and the collection
   access check.
5. Add bucket routes, the list implementation, lookup, and move.
6. Update the web sandbox to browse buckets/prefixes and show addresses.
7. Update MCP: `list_documents` accepts `bucket`, `prefix`, `delimiter`,
   `maxKeys`, `continuationToken`; `create_document` accepts `key`. The MCP
   token becomes a scope token.
8. Update OpenAPI, `/docs`, the MCP reference, and the embedding guide with the
   new claims and routes.
9. Update E2E: two buckets, two tokens, list isolation, cross-bucket document
   404, Hocuspocus rejection, move within a bucket, admin cross-bucket move.

Host integrations must add `bucket` and `prefix` to minted JWTs before
upgrading. There is no fallback that treats a missing scope as global.

## Security notes

- Scope comes only from verified claims. Headers, query parameters, and request
  bodies never widen it.
- Document ids outside the scope return 404, so a token cannot enumerate other
  buckets by id.
- A token minted before a move may stop working after the move; that is the
  intended boundary behaviour. Hocuspocus closes affected live connections.
- The service token is a wildcard and must remain server-side. It bypasses
  bucket isolation by design.
- Bucket isolation is not encryption. A document that is copied or shared
  outside a bucket is governed by the new token the host mints for it.
- Keys are untrusted input: normalize, validate, and parameterize every query.

## What we copy from S3, and what we do not

**Copy:** bucket + key addressing, prefixes as folders, `delimiter` and
`commonPrefixes`, `max-keys`/continuation tokens, lexicographic listing,
`NoSuchKey`/`AccessDenied`/`KeyAlreadyExists` style errors, and a
bucket/prefix-scoped credential.

**Do not copy:** XML, SigV4, global names, object immutability, `PUT`
overwrite, presigned URLs, S3 versioning, per-object ACLs, and eventual
consistency. Document identity stays with the UUID, not the key.

## Calls made in this design

- Bucket + key instead of one `path` string, to match the S3 mental model.
- One bucket per token; multi-bucket grants are deferred.
- Token prefixes are folder-boundary (`""` or ending in `/`); list prefixes
  remain arbitrary S3-style filters.
- `lookup` requires a scope token, applies the prefix scope, and returns 404
  for anything outside it.
- Move is a dedicated `POST …/move`, not a generic `PATCH`, so the two-sided
  check and audit are explicit. A move closes all live connections for the
  document; clients reconnect.
- Out-of-scope document ids return 404; explicit out-of-scope collection
  requests return 403.
- `sort=key` is the S3-like default; `sort=updated` is a flat recent view.
- The continuation token records the last raw key scanned, so delimiter pages
  cannot duplicate or split a common prefix.
- The flat `/api/documents` routes remain as deprecated single-bucket aliases.
- `AUTH_SERVICE_TOKEN` administers buckets and cross-bucket moves only; it is
  not a document-content or Hocuspocus credential. Dev no-token remains a full
  wildcard.
- `POST /api/dev/token` mints either a document token or a scope token, so the
  sandbox and E2E can exercise bucket isolation.

## Acceptance criteria

- Two tokens scoped to two buckets see only their own documents, including
  through comments, assets, history, translations, and Hocuspocus.
- A document id from another bucket returns 404 on every document route.
- `prefix` + `delimiter` listing returns the same shape of documents and
  common prefixes an S3 user expects, with stable continuation tokens.
- Creating at an existing key returns 409 and never replaces content.
- Moving within a scope succeeds and is audited; moving outside the token
  scope returns 403; moving across buckets requires the admin token.
- A move that leaves a live connection's scope closes that connection.
- Existing documents appear under `default/<id>` after migration.
- The web sandbox, MCP tools, OpenAPI, and docs all use the new routes and
  claims, and `mise run ci` stays green.
