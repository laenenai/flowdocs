# HTTP API and authentication

This page is the map. The complete request/response contract, field shapes, and
error semantics are in [API.md](API.md). The OpenAPI 3.1 document is
[`openapi.json`](openapi.json), served at `/openapi.json` and rendered with
Swagger UI at `/docs`. `GET /api` returns a discovery document. The same surface
is available under `/api/openapi.json`, `/api/docs`, and `/api/docs/mcp`.

Hocuspocus WebSocket synchronization is a separate protocol and is not part of
the OpenAPI surface. MCP tools are documented in the [MCP guide](mcp.md).

Base URL for local development: `http://localhost:3000`.

## Authentication modes

`AUTH_MODE` defaults to **`jwt`**. Dev mode must be explicitly opted into and is
refused when `NODE_ENV=production`.

### JWT mode (production)

REST uses `Authorization: Bearer <jwt>`. Hocuspocus uses the provider `token`
option (the editor's `accessToken` prop).

The host backend mints a short-lived token scoped to one bucket, one
folder-boundary prefix, and one base role. It may optionally narrow to one
document and carry named template roles:

```json
{
  "iss": "https://app.example.com",
  "aud": "lexical-collab",
  "sub": "user_123",
  "name": "Ada Lovelace",
  "color": "#2563eb",
  "bucket": "acme",
  "prefix": "contracts/",
  "role": "editor",
  "doc": "2e9fd023-7bee-4270-a2b2-18d630b7b041",
  "templateRoles": {
    "vendor-policy": ["finance-reviewer"]
  },
  "exp": 1760000300
}
```

The server verifies signature, `iss`, `aud`, `exp`/`nbf`, the required
`bucket`/`prefix`, a known `role`, and optional `doc`. The actor always comes
from the verified claims; `X-Actor-*` headers are ignored when a JWT is present.
A token for one document cannot open another.

Base roles: `viewer`, `commenter`, `editor`, `reviewer`, `owner`. Template
`acl` roles are carried in `templateRoles` and can only add section grants. See
[Concepts — Roles and capabilities](concepts.md#roles-and-capabilities).

Tokens are verified per REST request and each time a Hocuspocus connection
authenticates (initially and on in-place token sync). An open WebSocket is not
re-verified merely because the JWT expires, so a host running long sessions
should refresh before expiry. Pass `refreshAccessToken` so the editor can mint a
fresh JWT and send it over the live connection, or replace `accessToken` (which
is also sent in place). See
[Security — Token lifetime and refresh](SECURITY.md#token-lifetime-and-refresh).

JWT configuration:

```dotenv
AUTH_MODE=jwt
AUTH_ISSUER=https://app.example.com
AUTH_AUDIENCE=lexical-collab
AUTH_JWKS_URL=https://app.example.com/.well-known/jwks.json
# or AUTH_PUBLIC_KEY_FILE=/path/to/public.pem
AUTH_SERVICE_TOKEN=<long-random-service-token>
AUTH_DISABLE_COLLECTION_ROUTES=false
```

`AUTH_ISSUER` is required. One of `AUTH_JWKS_URL` or `AUTH_PUBLIC_KEY_FILE` is
required. `AUTH_SERVICE_TOKEN` is required unless collection routes are disabled
with `AUTH_DISABLE_COLLECTION_ROUTES=true`.

`AUTH_SERVICE_TOKEN` is the system/admin credential for bucket administration
and cross-bucket moves only. It is **not** accepted by document content routes
or Hocuspocus.

### Dev mode (local only)

```dotenv
AUTH_MODE=dev
```

`POST /api/dev/token` signs a real short-lived Ed25519 JWT with an in-memory
keypair. Tokens expire after one hour. The keypair is never persisted;
restarting the server invalidates all dev tokens.

Request either a document token or a bucket/prefix token — never both:

```json
{"documentId": "2e9fd023-7bee-4270-a2b2-18d630b7b041", "role": "editor", "name": "Ada"}
```

```json
{"bucket": "default", "prefix": "contracts/", "role": "editor", "name": "Ada"}
```

Both forms accept an optional `templateRoles`. The response is `{token}`.

Requests without a token fall back to the built-in dev actor. MCP can send
`COLLAB_ACTOR_ID`, `COLLAB_ACTOR_NAME`, and `COLLAB_ACTOR_COLOR` as
`X-Actor-*` headers in dev mode.

### Discovery and docs

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Pure liveness; `{ok: true}` without dependency checks. |
| GET | `/api/ready` | Readiness for API traffic: Postgres, migrations, and drain state. |
| GET | `/api/auth/config` | Public auth mode; `{mode: "dev" \| "jwt"}`. |
| GET | `/api` | API discovery document. |
| GET | `/openapi.json`, `/api/openapi.json` | OpenAPI 3.1 document. |
| GET | `/docs`, `/api/docs` | Swagger UI. |
| GET | `/docs/mcp`, `/api/docs/mcp` | Rendered MCP tool reference. |
| GET | `/mcp-tools.json`, `/api/mcp-tools.json` | Generated MCP tool manifest. |

Set `API_DOCS_ENABLED=false` to stop serving the OpenAPI document and Swagger UI.

## Buckets, keys, and prefixes

A document has a UUID and an S3-style address `bucket/key`. Bucket names match
`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`. Keys are NFC-normalized UTF-8, at most 1024
bytes, without control characters, leading/trailing `/`, empty segments, or
`.`/`..` segments. `(bucket, key)` is unique.

Token containment:

```text
scope.bucket === document.bucket
&& (scope.prefix === "" || document.key.startsWith(scope.prefix))
&& (scope.doc === undefined || scope.doc === document.id)
```

Prefixes are `""` or end in `/`, so `/contracts/` never matches
`/contracts-secret/`. Out-of-scope document ids return `404 NoSuchKey`; explicit
out-of-scope list/create/move requests return `403 AccessDenied`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/buckets` | Buckets this token can see. |
| POST | `/api/buckets` | Admin/service only. `{name, displayName?}`. |
| GET | `/api/buckets/:bucket` | Bucket summary. |
| DELETE | `/api/buckets/:bucket` | Admin/service only. `409 BucketNotEmpty` if non-empty. |
| GET | `/api/buckets/:bucket/documents` | List with `prefix`, `delimiter`, `max-keys`, `continuation-token`, `sort`. |
| POST | `/api/buckets/:bucket/documents` | Create; canonical route; accepts `templateId`, `templateVersion`, `locale`, `author`. |
| GET | `/api/buckets/:bucket/documents/lookup?key=…` | Look up one key inside the token scope. |

List parameters: `prefix` (inside the token prefix), `delimiter` (`/` groups
deeper keys into `commonPrefixes`), `max-keys` (1–1000, default 100),
`continuation-token` (opaque, bound to bucket/prefix/delimiter/sort), and
`sort` (`key` or `updated`).

## Documents

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents` | Deprecated flat alias; `{documents}` sorted by update. Uses the token bucket. |
| POST | `/api/documents` | Deprecated flat alias; uses the token bucket. |
| GET | `/api/documents/:id` | `DocumentSummary`. |
| PATCH | `/api/documents/:id` | `{title}`; owner only. |
| POST | `/api/documents/:id/move` | `{bucket?, key?}`; owner on source, token must contain both; closes live connections. |
| DELETE | `/api/documents/:id` | Owner only. Deletes the document row (comment/asset rows cascade); delete assets first if you need their ciphertext objects removed. |
| GET | `/api/documents/:id/markdown` | Whole-document Markdown export. |
| PUT | `/api/documents/:id/markdown` | Whole-document Markdown import; `409 SectionedDocumentImport` for schema 2. |
| GET | `/api/documents/:id/history` | List versions (`limit`, default 100). |
| GET | `/api/documents/:id/history/:versionId` | Version detail with Markdown preview. |
| POST | `/api/documents/:id/history/:versionId/restore` | Restore; appends a new version. |

`DocumentSummary` is `{id, bucket, key, address, title, createdAt, updatedAt}`.

## Templates

The HTTP surface validates raw template source, publishes it, lists and
inspects published templates, and creates documents from them. The CLI
(`npm run templates:publish`) remains as the service/ops path.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/templates/validate` | Lint raw YAML/JSON without database writes; `200` with `{valid, …}`. |
| POST | `/api/templates` | Publish source; administrator or bucket-wide owner; `201 PublishedTemplate`. |
| GET | `/api/templates?bucket=` | Visible template summaries. Deployment templates are always included. |
| GET | `/api/templates/:id/versions/:version` | Full manifest detail. |
| POST | `/api/buckets/:bucket/documents` | Create from `templateId`, optional `templateVersion` and `locale`. |

A template outside the caller's scope returns `404 TemplateNotFound`. An
ordinary token naming another bucket returns `403 AccessDenied`; the service
token and dev wildcard may inspect another bucket.

Full shapes: [API — Templates](API.md#templates) and
[Template reference](templates.md).

## Review requirements and lifecycle

The server is the authority. The projection only hints at what the caller may
do; every action route re-checks its capability.

| Method | Path | Capability |
| --- | --- | --- |
| GET | `/api/documents/:id/requirements` | document `read` |
| POST | `/api/documents/:id/blocks/:blockId/approval` | `review`; body `{decision, expectedDigest, reason?}` |
| POST | `/api/documents/:id/blocks/:blockId/restore` | `write` |
| POST | `/api/documents/:id/submit` | `write`; body `{expectedManifestDigest}` |
| POST | `/api/documents/:id/accept` | `review`; body `{expectedManifestDigest, reason?}` |
| POST | `/api/documents/:id/return` | `review`; body `{expectedManifestDigest, reason}` |
| POST | `/api/documents/:id/reopen` | `review`; body `{reason}` |
| POST | `/api/documents/:id/comments/:threadId/blocking` | `review`; body `{blocking, reason?}` |
| POST | `/api/documents/:id/blocks/:blockId/lock` | document `read` + section edit/override; body `{locked, reason?}` |

Submit-first order is binding: blocks can be approved only after submission.
The author cannot approve or accept their own document. `409 BlockChanged` and
`409 DocumentChanged` mean the caller's digest is stale; re-read requirements
and retry. `409 RequirementsNotMet` and `409 AcceptanceNotMet` include failing
blocks, checks, and blocking comments.

Full status machine, digest rules, and projection fields:
[Concepts — Digests and acceptance](concepts.md#digests-and-acceptance) and
[API — Review requirements and lifecycle](API.md#review-requirements-and-lifecycle).

## Blocks

Block operations run against the live Hocuspocus room, so connected editors see
changes immediately. Blocks are the addressable root children of a flat document
and the addressable children of each section in a sectioned document. Section
wrappers are never returned as blocks.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/blocks` | `{blocks: BlockSummary[]}` |
| GET | `/api/documents/:id/blocks/:blockId` | One block. |
| GET | `/api/documents/:id/blocks/:blockId/markdown` | Block Markdown. |
| PUT | `/api/documents/:id/blocks/:blockId/markdown` | Replace block content from Markdown. |
| POST | `/api/documents/:id/blocks` | Insert Markdown blocks; `{markdown, afterBlockId?}`. |
| DELETE | `/api/documents/:id/blocks/:blockId` | Delete; leaves an empty paragraph if it was the last block. |

Markdown is CommonMark + GFM. Import is lossy for underline, colors, merged
cells, and column widths. See [API — Blocks](API.md#blocks).

## Comments

The editor stores only thread ids as Lexical marks. Thread bodies, authors,
replies, and resolved state live in the comment store.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/comments` | `{threads}` |
| POST | `/api/documents/:id/comments` | `{id?, quote, body, author?, assetId?, x?, y?, blockId?}` |
| POST | `/api/documents/:id/comments/:threadId/replies` | `{body, author}` |
| PATCH | `/api/documents/:id/comments/:threadId` | `{resolved}` |
| POST | `/api/documents/:id/comments/:threadId/blocking` | `{blocking, reason?}`; requires `review` |
| DELETE | `/api/documents/:id/comments/:threadId` | Delete thread. |

Image threads omit `quote` and send `{assetId, x, y}`; the server verifies the
asset belongs to the document and the coordinates are finite and within `[0,1]`.
A blocking thread gates submission/acceptance. Resolving a blocking thread
clears the blocker and requires `review`; it does not restore an earlier
acceptance.

See [API — Comments](API.md#comments) and
[Editor — Comments](editor.md#comments).

## History

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/history?limit=100` | Version summaries. |
| GET | `/api/documents/:id/history/:versionId` | Detail plus Markdown preview. |
| POST | `/api/documents/:id/history/:versionId/restore` | Restore through the live room; appends a new version. |

Versions coalesce after 1.5 s of quiet (maximum 5 s). Restoring a sectioned
document with a flat state returns `409 SectionStructureMismatch`; restoring
over a locked block returns `409 LockedBlockRestore`. See
[API — History](API.md#history).

## Translations

Translations are a cached, read-only projection of the document's addressable
blocks, including blocks inside sections. They are not stored in the source Yjs
document. `GET` requires document `read`; creating/refreshing and deleting a
snapshot require document `write`.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/translations` | Cached snapshots. |
| GET | `/api/documents/:id/translations/:language` | One snapshot; `404` when no cache exists. |
| POST | `/api/documents/:id/translations/:language` | Create/refresh; `{sourceLanguage?}`. |
| DELETE | `/api/documents/:id/translations/:language` | Remove cached snapshot. |

`language` and `sourceLanguage` are short BCP 47 tags such as `ar`, `en`, or
`pt-BR`; `sourceLanguage` defaults to `en`. `POST` reuses unchanged blocks by
source hash and only sends changed blocks to the provider. A provider failure
leaves the previous snapshot intact.

Providers: `TRANSLATION_PROVIDER=mock` (default when no HTTP URL is configured)
prefixes each block with `[<language>]`; `http` forwards changed segments to
`TRANSLATION_API_URL` with optional bearer `TRANSLATION_API_KEY`. See
[API — Translations](API.md#translations) and
[Translation design](TRANSLATION.md).

## Assets

Images are validated, metadata-stripped, encrypted by the server, and stored as
ciphertext. The browser reads through an authenticated proxy.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/documents/:id/assets` | Raw image bytes with `Content-Type: image/*`; `write` required. |
| GET | `/api/documents/:id/assets/:assetId?variant=thumb\|medium\|full` | Decrypted bytes; `read` required; default `full`. |
| DELETE | `/api/documents/:id/assets/:assetId` | Crypto-shred the row, then remove the object. |

Accepted formats: JPEG, PNG, WebP, AVIF, GIF. SVG is not accepted. The hard cap
is `ASSET_MAX_BYTES`, default 10 MiB and never above 15 MiB. JPEG/PNG/WebP get
encrypted `thumb` (320 px) and `medium` (960 px) renditions; GIF/AVIF are
full-only. See [API — Assets](API.md#assets) and
[Security](SECURITY.md#5-images-capped-single-shot-app-encrypted).

## Host anchors

Anchors are client-rendered nodes. The server stores only:

```json
{
  "type": "host-anchor",
  "version": 1,
  "anchorType": "customer",
  "ref": "alice-johnson",
  "label": "Alice Johnson",
  "display": "inline"
}
```

`display` is `inline` or `block`. The host renderer resolves `ref`; the server
never fetches it. Markdown export is label-only by default; set
`ANCHOR_EXPORT_REFS=true` to export `[label](anchor:<type>:<ref>)` links. See
[API — Host anchors](API.md#host-anchors).

## Export and import (`.flowdoc`)

`.flowdoc` is a versioned ZIP containing a Lexical `SerializedEditorState`, not
Markdown. It preserves custom nodes, anchors, block ids, and supported node
state. Translations are excluded. Import always creates a new document with new
document, asset, comment-thread, and reply ids; block ids are preserved and
asset/comment references are remapped.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/export?profile=archive\|content&includeHistory=false` | ZIP bytes. `archive` requires owner; `content` requires read. |
| POST | `/api/buckets/:bucket/documents/import` | Multipart `file`; optional `key`, `title`, `mode=new`, `includeHistory=true`. |

Limits, quotas, idempotency, the container manifest, and the backup/restore
procedure are in [API — FlowDoc export and import](API.md#flowdoc-export-and-import)
and the [operator runbook](runbooks/flowdoc-import-export.md). Export bytes are
**plaintext**; server-side encryption at rest does not protect a downloaded
archive.

## Errors

Errors are JSON:

```json
{"error": "message", "code": "OptionalCode"}
```

with a 4xx/5xx status. Common families:

| Status | Meaning |
| --- | --- |
| `400` | Malformed request, invalid key/bucket option, unsupported import mode. |
| `401` | Missing/invalid credentials or a malformed token claim. |
| `403` | Valid credentials but insufficient role/scope (`AccessDenied`, `SelfApproval`, `WriteDenied`, `ReviewDenied`). |
| `404` | Missing or out-of-scope document, block, template, or asset variant (`NoSuchKey`, `TemplateNotFound`). |
| `409` | Conflict: locked content (`BlockLocked`), stale digest (`BlockChanged`, `DocumentChanged`), unmet requirements, duplicate key, invalid transition, locked restore, unsupported workflow. |
| `413` | Payload too large (assets or import limits). |
| `415` | Unsupported image/media. |
| `422` | Semantic validation and integrity failures. |
| `429` | Rate limited; check `Retry-After`. |
| `503` | Import concurrency unavailable; check `Retry-After`. |

The complete code list is in [API.md](API.md). For the action-specific review
errors, see [API — Review requirements and lifecycle](API.md#review-requirements-and-lifecycle).
