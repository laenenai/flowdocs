# HTTP API contract (MVP)

Base URL: `http://localhost:3000`.

An OpenAPI 3.1 document is served at `/openapi.json` and rendered with
Swagger UI at `/docs`. The same surface is available under `/api`
(`/api/openapi.json`, `/api/docs`), and `GET /api` returns a discovery
document. The source file is [`docs/openapi.json`](openapi.json). Hocuspocus
WebSocket synchronization is a separate protocol and is not part of this HTTP
contract.

The stdio MCP tools are not HTTP operations and are therefore not in the
OpenAPI document. Their generated reference is served at `/docs/mcp` (or
`/api/docs/mcp`), and the raw manifest is `/mcp-tools.json` (or
`/api/mcp-tools.json`). Both come from the MCP server's real `tools/list`
response; `npm run docs:mcp` regenerates them and
`npm run docs:mcp:check` fails if they drift.

All responses are JSON unless noted. Errors are `{ "error": "message", "code"?: string }`
with a 4xx/5xx status. Document routes require `Authorization: Bearer <jwt>` in
JWT mode. A token is scoped to one `bucket`, one folder-boundary `prefix`, and
one role (`viewer`, `commenter`, `editor`, `owner`); it may additionally carry
an optional `doc` claim narrowing it to one document. Capabilities are enforced
by the server and by Hocuspocus, not just the UI. In `AUTH_MODE=dev` the sandbox
mints a short-lived token from `POST /api/dev/token` and uses the same paths.

Actor headers (`X-Actor-*`) are ignored when a verified JWT is present; the
actor always comes from the token claims. `AUTH_SERVICE_TOKEN` administers
buckets and performs cross-bucket moves; it is never accepted by document
content routes or Hocuspocus. Dev mode without a token is a local wildcard.

## Addresses and scopes

A document has a stable `id` plus an S3-style address `bucket/key`.
`bucket` matches `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`; `key` is NFC-normalized
UTF-8 without control characters, leading/trailing `/`, empty segments, or
`.`/`..` segments, and is at most 1024 bytes. `UNIQUE (bucket, key)` is
enforced. Existing documents live at `default/<id>`.

Token containment is `scope.bucket === document.bucket &&
(scope.prefix === '' || document.key.startsWith(scope.prefix)) &&
(scope.doc === undefined || scope.doc === document.id)`. Token prefixes are
`""` or end in `/`, so `/contracts/` never matches `/contracts-secret/`.
Out-of-scope document ids and lookups return `404 NoSuchKey`; explicit
out-of-scope list/create/move requests return `403 AccessDenied`.

`POST /api/dev/token` accepts either `{documentId, role}` or
`{bucket, prefix?, role}` (never both). A document token is narrowed by `doc`
and uses the document key's parent folder as its prefix.

## Actor attribution (MVP)

In `AUTH_MODE=dev`, requests without a token fall back to the dev user. MCP
reads `COLLAB_ACTOR_ID`, `COLLAB_ACTOR_NAME`, and `COLLAB_ACTOR_COLOR`.
Production integrations must mint a document-scoped JWT instead.

## Buckets

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/buckets` | – | `{ buckets: BucketSummary[] }` |
| POST | `/api/buckets` | `{ name: string, displayName?: string }` | `201 { bucket }` |
| GET | `/api/buckets/:bucket` | – | `{ bucket }` |
| DELETE | `/api/buckets/:bucket` | – | `204` |
| GET | `/api/buckets/:bucket/documents` | – | `BucketDocumentList` |
| POST | `/api/buckets/:bucket/documents` | `{ key?: string, title?: string }` | `201 DocumentSummary` |
| GET | `/api/buckets/:bucket/documents/lookup?key=…` | – | `DocumentSummary` |

`GET /api/buckets` is the discovery route. A scoped token sees only its own
bucket (or `[]` if the bucket row is missing); the service token and dev
wildcard see every bucket. Bucket creation/deletion requires the service token
or dev wildcard. Deleting `default` is forbidden and deleting a non-empty
bucket returns `409 BucketNotEmpty`.

Listing parameters:

| Parameter | Meaning |
| --- | --- |
| `prefix` | Filter inside the token prefix; defaults to the token prefix. Broader/sibling prefixes are `403`. |
| `delimiter` | Omitted or `/`. Keys whose remainder contains `/` collapse into `commonPrefixes`. |
| `max-keys` | 1–1000, default 100. One common prefix counts as one key. |
| `continuation-token` | Opaque token from the previous truncated page, bound to bucket/prefix/delimiter/sort. |
| `sort` | `key` (default, lexicographic) or `updated` (flat recent list, no commonPrefixes). |

```ts
type BucketDocumentList = {
  bucket: string;
  prefix: string;
  delimiter: '' | '/';
  maxKeys: number;
  sort: 'key' | 'updated';
  isTruncated: boolean;
  nextContinuationToken?: string;
  documents: DocumentSummary[];
  commonPrefixes: string[];
};

type DocumentSummary = {
  id: string;
  bucket: string;
  key: string;
  address: string; // `${bucket}/${key}`
  title: string;
  createdAt: string; // ISO
  updatedAt: string; // ISO
};

type BucketSummary = {
  name: string;
  displayName?: string;
  createdAt: string;
  createdBy?: string;
};
```

Creating at an existing key returns `409 KeyAlreadyExists` and never replaces
content. A missing key is generated as `prefix + slug(title)` with `-2`, `-3`,
… on collision. Lookup applies the token prefix and returns `404 NoSuchKey` for
a missing or out-of-scope key.

## Documents

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/health` | – | `{ ok: true }` |
| GET | `/api/documents` | – | `{ documents: DocumentSummary[] }` (deprecated alias) |
| POST | `/api/documents` | `{ key?: string, title?: string }` | `201 DocumentSummary` (deprecated alias) |
| GET | `/api/documents/:id` | – | `DocumentSummary` |
| PATCH | `/api/documents/:id` | `{ title: string }` | `DocumentSummary` |
| POST | `/api/documents/:id/move` | `{ bucket?: string, key?: string }` | `DocumentSummary` |
| DELETE | `/api/documents/:id` | – | `204` |
| GET | `/api/documents/:id/markdown` | – | `{ markdown: string }` |
| PUT | `/api/documents/:id/markdown` | `{ markdown: string }` | `{ ok: true }` |
| GET | `/api/documents/:id/history?limit=100` | – | `{ versions: HistoryVersionSummary[] }` |
| GET | `/api/documents/:id/history/:versionId` | – | `{ version: HistoryVersionDetail }` |
| POST | `/api/documents/:id/history/:versionId/restore` | – | `{ ok: true }` |

The flat collection routes are deprecated single-bucket aliases. A scope token
uses its own bucket and prefix; the service token or dev wildcard uses
`default` unless `?bucket=` is supplied. They never cross a bucket on their
own and keep the `{ documents }` shape with `sort=updated` order.

Move requires `owner` on the source document and a scope token with no `doc`
claim. The token must contain both source and destination; crossing buckets
requires the service token. Destination collision is `409 KeyAlreadyExists`,
and a successful move is audited in `document_moves` and closes all live
Hocuspocus connections for the document. Moving to the same address is a
no-op.

## History

Every document has an append-only version log. Versions are created from Yjs
updates, coalesced into one entry after 1.5 s of quiet (maximum 5 s), so a burst
of typing becomes one readable change rather than one row per keystroke. The
summary is a block-level diff (`added 2 blocks, edited 1 block`), not a
character diff.

```ts
type HistoryVersionSummary = {
  id: number;
  documentId: string;
  actor: {id: string; name: string; color?: string};
  actors: Array<{id: string; name: string; color?: string}>;
  summary: string;
  createdAt: string; // ISO
};

type HistoryVersionDetail = HistoryVersionSummary & {
  markdown: string;
};
```

`actors` contains everyone whose changes were coalesced into that version;
`actor` is the last writer. Each version stores a full Yjs snapshot, so history
is simple and restorable but grows with document size. `GET .../history/:id`
returns the snapshot rendered as Markdown for preview. Restoring writes the
version's content back through the live Hocuspocus room and appends a new
`Restored version from …` entry; the current content is never deleted from the
log.

## Blocks

Blocks are top-level root children. They have stable ids from Lexical's
`BlockIdExtension`. All block operations run against the live Hocuspocus room,
so connected editors see changes immediately.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/documents/:id/blocks` | – | `{ blocks: BlockSummary[] }` |
| GET | `/api/documents/:id/blocks/:blockId` | – | `{ block: BlockSummary }` |
| GET | `/api/documents/:id/blocks/:blockId/markdown` | – | `{ blockId: string, markdown: string }` |
| PUT | `/api/documents/:id/blocks/:blockId/markdown` | `{ markdown: string }` | `{ blockId: string }` |
| POST | `/api/documents/:id/blocks` | `{ markdown: string, afterBlockId?: string }` | `{ inserted: number, blockIds: string[] }` |
| DELETE | `/api/documents/:id/blocks/:blockId` | – | `204` |

```ts
type BlockSummary = {
  id: string;
  index: number;
  type: string; // e.g. "paragraph", "heading", "list", "table"
  text: string; // plain text preview
};
```

If `afterBlockId` is omitted on `POST /blocks`, the new blocks are appended to
the end. Replacing a block with Markdown that produces multiple blocks replaces
the old block with all of them. Deleting the last block leaves an empty
paragraph.

Markdown is CommonMark + GFM (tables, task lists, strikethrough) through
`@lexical/mdast` 0.54.0. Markdown import is lossy for editor-only features such
as underline, colors, merged table cells, and column widths.

## Translations

Translations are a cached, read-only projection of the document's top-level
blocks. They are not stored in the source Yjs document. A snapshot is keyed by
stable `blockId`, so moving or editing a block keeps the rest of the
translation aligned. Requesting a translation with no cached rows returns
`404`; translating creates or refreshes the snapshot and returns it.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/documents/:id/translations` | – | `{ translations: TranslationSnapshot[] }` |
| GET | `/api/documents/:id/translations/:language` | – | `{ translation: TranslationSnapshot }` |
| POST | `/api/documents/:id/translations/:language` | `{ sourceLanguage?: string }` | `{ translation: TranslationSnapshot }` |
| DELETE | `/api/documents/:id/translations/:language` | – | `204` |

`language` and `sourceLanguage` are short BCP 47 tags such as `ar`, `en`, or
`pt-BR`; `sourceLanguage` defaults to `en`. `POST` reuses unchanged blocks from
the cache and only sends changed blocks to the configured provider. A provider
failure leaves the previous snapshot intact.

```ts
type TranslationSegment = {
  blockId: string;
  markdown: string;
};

type TranslationSnapshot = {
  documentId: string;
  language: string;
  sourceHash: string; // hashes source blocks + sourceLanguage + provider
  segments: TranslationSegment[]; // in current document order
  updatedAt: string; // ISO
  provider: string; // e.g. "mock" or "http"
};
```

The server picks the provider from `TRANSLATION_PROVIDER`. `mock` prefixes each
block with `[<language>]` and is the default when no HTTP provider URL is
configured; `http` forwards changed segments to `TRANSLATION_API_URL` with an
optional bearer `TRANSLATION_API_KEY`. The React package's
`createHttpTranslationAdapter` consumes these routes and can be pointed at any
service implementing the same contract.

## Comments

The editor stores only thread ids in the Lexical document (via
`MarkStateExtension`). Thread bodies, authors, replies, and resolved state live
in the comment store. The default store is this API; the React package accepts
any adapter that implements the same contract.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/documents/:id/comments` | – | `{ threads: CommentThread[] }` |
| POST | `/api/documents/:id/comments` | `{ id?, quote, body, author }` | `201 { thread }` |
| POST | `/api/documents/:id/comments/:threadId/replies` | `{ body, author }` | `201 { thread }` |
| PATCH | `/api/documents/:id/comments/:threadId` | `{ resolved: boolean }` | `{ thread }` |
| DELETE | `/api/documents/:id/comments/:threadId` | – | `204` |

```ts
type CommentAuthor = { id: string; name: string; color?: string };

type CommentReply = {
  id: string;
  threadId: string;
  body: string;
  author: CommentAuthor;
  createdAt: string;
};

type ImageCommentAnchor = {
  kind: 'image';
  assetId: string;
  x: number; // normalized 0..1
  y: number; // normalized 0..1
};

type CommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: CommentAuthor;
  anchor: {kind: 'text'} | ImageCommentAnchor;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
};
```

`id` on create is the same id stored as the Lexical mark. The client generates
it before creating the thread, so the mark and the persisted thread cannot
drift. Deleting a document cascades to its comment threads and replies.

Image threads omit `quote` and send `{assetId, x, y}` instead; the server
verifies the asset belongs to the document and that both coordinates are finite
and within `[0,1]`. Viewers can read pins but receive `403` when creating one.

## Host anchors

Anchors are client-rendered nodes. The server stores only the payload:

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

`display` is `inline` or `block`. The host `render` component resolves `ref`
against its own API; the collaboration server never fetches it. Markdown export
is label-only by default. Set `ANCHOR_EXPORT_REFS=true` to export
`[label](anchor:<type>:<ref>)` links instead.

## Assets

Images are validated, metadata-stripped, and encrypted by the server. The
object store only holds ciphertext; the browser reads through an authenticated
proxy and renders a short-lived blob URL. `ImageNode` stores only the asset id
and display metadata. SVG is not accepted.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/documents/:id/assets` | raw image bytes (`Content-Type: image/*`) | `201 { asset }` |
| GET | `/api/documents/:id/assets/:assetId?variant=thumb\|medium\|full` | – | decrypted image bytes (default `full`) |
| DELETE | `/api/documents/:id/assets/:assetId` | – | `204` |

```ts
type AssetSummary = {
  id: string;
  documentId: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'image/avif' | 'image/gif';
  byteSize: number;
  width: number;
  height: number;
  sha256: string;
  createdAt: string;
  variants: Array<{
    name: 'thumb' | 'medium' | 'full';
    mimeType: string;
    byteSize: number;
    width: number;
    height: number;
    sha256: string;
  }>;
};
```

Upload requires `write`; read requires `read`. The hard cap defaults to 10 MiB
(`ASSET_MAX_BYTES`, never above 15 MiB). Oversized bodies return `413`;
unsupported or malformed images return `415`. JPEG/PNG/WebP uploads produce
encrypted `thumb` (320 px) and `medium` (960 px) renditions; GIF/AVIF stay
full-only. Each rendition has its own DEK and ciphertext object. Unknown
`variant` values return `400`; a missing rendition returns `404`. `GET` returns `Content-Type`,
`Content-Length`, a quoted SHA-256 `ETag`, `Cache-Control: private`, and
`X-Content-Type-Options: nosniff`. DELETE crypto-shreds the row first and then
removes the ciphertext object.
