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
document and carry verified tree grants:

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
  "treeGrants": [
    {
      "treeId": "2e9fd023-7bee-4270-a2b2-18d630b7b041",
      "bucket": "acme",
      "prefix": "contracts/",
      "role": "reviewer"
    }
  ],
  "exp": 1760000300
}
```

The server verifies signature, `iss`, `aud`, `exp`/`nbf`, the required
`bucket`/`prefix`, a known `role`, and optional `doc`. The actor always comes
from the verified claims; `X-Actor-*` headers are ignored when a JWT is present.
A token for one document cannot open another.

Base roles: `viewer`, `commenter`, `editor`, `reviewer`, `owner`. A tree grant
names the verified tree, bucket, prefix, and role; node capabilities are
derived from that role and the pinned tree ACL. See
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

A document request may also carry `treeGrants`; each grant names a verified
`treeId`, `bucket`, `prefix`, and `role`. The response is `{token}`.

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
| PUT | `/api/documents/:id/markdown` | Whole-document Markdown import of a flat section content document. |
| GET | `/api/documents/:id/history` | List versions (`limit`, default 100). |
| GET | `/api/documents/:id/history/:versionId` | Version detail with Markdown preview. |
| POST | `/api/documents/:id/history/:versionId/restore` | Restore; appends a new version. |

`DocumentSummary` is `{id, bucket, key, address, title, createdAt, updatedAt}`.

## Templates and tree creation

Templates are schema-1 tree manifests. `POST /api/templates/validate` lints raw
YAML/JSON without database writes; `POST /api/templates` revalidates and
publishes (administrator, or a bucket-wide owner for its own bucket). The CLI
(`npm run templates:publish`) remains the service/ops path.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/templates/validate` | Lint raw YAML/JSON; `200 {valid, …}`. |
| POST | `/api/templates` | Publish a tree manifest; `201 PublishedTemplate`. |
| GET | `/api/templates?bucket=` | Visible tree template summaries. Deployment templates are always included. |
| GET | `/api/templates/:id/versions/:version` | Full tree manifest detail. |
| POST | `/api/documents` | Create a tree in the token bucket; body `{title?, key?, kind:'tree', templateId, templateVersion, locale?}`. |
| POST | `/api/buckets/:bucket/documents` | Canonical create route; same body. |

Creation returns `{document, treeVersion, rootId, template, placementMap}`.
An unqualified create pins the deployment default. A template outside the
caller scope returns `404 TemplateNotFound`; an ordinary token naming another
bucket returns `403 AccessDenied`. Full shapes:
[API — Templates](API.md#templates).

## Tree authoring and metadata

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/tree/metadata` | `{id, bucket, key, kind:'tree', contentDocumentId}`; a section content id resolves to its tree. |
| GET | `/api/documents/:id/tree` | Filtered `TreeSnapshot`. |
| POST | `/api/documents/:id/tree/nodes` | Add a section; `If-Match: "tree-N"`. |
| PATCH | `/api/documents/:id/tree/nodes/:nodeId` | Rename; `If-Match`. |
| DELETE | `/api/documents/:id/tree/nodes/:nodeId` | Remove; `If-Match`. |
| POST | `/api/documents/:id/tree/move` | Reorder/reparent; `If-Match`. |
| POST | `/api/documents/:id/tree/template/preview` | `{templateVersion}` plan. |
| POST | `/api/documents/:id/tree/template/apply` | `{templateVersion, planHash}`. |
| GET | `/api/documents/:id/tree/history` | Owner tree history. |
| GET | `/api/documents/:id/tree/versions/:version` | Owner tree version detail. |
| POST | `/api/documents/:id/tree/restore` | Owner append-only restore; `If-Match`. |

Every action comes from the server's per-node `authoring` and `capabilities`
hints; clients never infer add/rename/move/remove policy. Hidden nodes are
omitted, and a child is visible only when its parent is visible. Deleting a
tree container returns `409 TreeContainerDeleteNotSupported`. Full shapes:
[API — Tree authoring and authorization](API.md#tree-authoring-and-authorization).

## Tree review requirements and lifecycle

The server is the authority; the projection only hints at what the caller may
do, and every action re-checks its capability. A submission binds to the
section digest; an edit after submit makes acceptance stale. The submitter and
the section's last editor cannot accept their own section.

| Method | Path | Body |
| --- | --- | --- |
| GET | `/api/documents/:id/tree/requirements` | – |
| POST | `/api/documents/:id/tree/sections/:nodeId/submit` | `{expectedDigest}` |
| POST | `/api/documents/:id/tree/sections/:nodeId/accept` | `{expectedDigest, reason?}` |
| POST | `/api/documents/:id/tree/sections/:nodeId/return` | `{expectedDigest, reason}` |
| POST | `/api/documents/:id/tree/sections/:nodeId/reopen` | `{reason}` |
| POST | `/api/documents/:id/tree/sections/:nodeId/blocks/:blockId/lock` | `{locked, reason?}` |
| POST | `/api/documents/:id/tree/accept` | `{reason?}` |
| POST | `/api/documents/:id/tree/return` | `{nodeIds, reason}` |
| POST | `/api/documents/:id/tree/reopen` | `{reason}` |

Submit requires required blocks present and every blocking check passing.
Accept requires a submitted section at the immutable submission digest, current
requirements still passing, and a different principal. Return/reopen require a
reason. Readonly blocks start locked; unlocking requires `manage_tree` or a
role named in the section type's `lockOverrideRoles`. The tree is `accepted`
only when every required section is accepted and passes its blocking checks.
Tree accept/return/reopen require `manage_tree`. Full state machine and DTOs:
[API — Tree review requirements and lifecycle](API.md#tree-review-requirements-and-lifecycle).

## Events

`GET /api/events?documents=<uuid>[,<uuid>]&afterEventSeq=<cursor>` is the
durable SSE stream; `Last-Event-ID` wins over `afterEventSeq`. Events include
`tree.reset`/`tree.changed`, `tree.invalidated`, node created/moved/renamed/
deleted/visibility/ACL events, and tree restore/instantiate/template-apply.
The `id:` field is the replay cursor (numeric for tree owners, opaque base64url
for section-scoped recipients). Events stay per-document-claims; hidden node
ids, labels, and positions are never sent, and a hidden move degrades to
`tree.changed`. Full contract:
[API — Events](API.md#events).

## Blocks

Blocks are the addressable root children of a section content document; the
tree structure is not returned as blocks. Block content routes run against the
live Hocuspocus room:

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/documents/:id/blocks` | `{blocks: BlockSummary[]}`. |
| GET | `/api/documents/:id/blocks/:blockId` | One block. |
| GET | `/api/documents/:id/blocks/:blockId/markdown` | Block Markdown. |
| PUT | `/api/documents/:id/blocks/:blockId/markdown` | Replace block content from Markdown. |
| POST | `/api/documents/:id/blocks` | Insert Markdown blocks; `{markdown, afterBlockId?}`. |
| DELETE | `/api/documents/:id/blocks/:blockId` | Delete; leaves an empty paragraph if last. |

See [API — Blocks](API.md#blocks).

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

## Errors

Errors are JSON:

```json
{"error": "message", "code": "OptionalCode"}
```

with a 4xx/5xx status. Common families:

| Status | Meaning |
| --- | --- |
| `400` | Malformed request, invalid key/bucket option, or template reference. |
| `401` | Missing/invalid credentials or a malformed token claim. |
| `403` | Valid credentials but insufficient role/scope (`AccessDenied`, `SelfApproval`, `WriteDenied`, `ReviewDenied`). |
| `404` | Missing or out-of-scope document, section, template, or asset variant (`NoSuchKey`, `TreeNotFound`, `TreeSectionNotFound`, `TemplateNotFound`). |
| `409` | Conflict: stale section digest or tree version (`TreeVersionConflict`), unmet requirements (`RequirementsNotMet`), duplicate key, locked restore, or invalid review transition. |
| `413` | Payload too large (assets). |
| `415` | Unsupported image/media. |
| `422` | Semantic validation and integrity failures. |
| `429` | Rate limited; check `Retry-After`. |
| `503` | Service unavailable or draining; check `Retry-After`. |

The complete code list is in [API.md](API.md). For action-specific review
errors, see [API — Tree review requirements and lifecycle](API.md#tree-review-requirements-and-lifecycle).
