# FlowDoc import/export format

**Status:** accepted with review resolutions and approved decisions (D1–D7);
not yet implemented
**Date:** 2026-12-05
**Depends on:** `2026-12-05-buckets-keys-design.md` (approved, implemented in
parallel). This work lands after that slice.
**Related:** `2026-12-04-host-anchors-images-annotations-design.md`,
`2026-12-05-live-comments-design.md`

## Intent

FlowDoc is currently reachable only through a live server: Postgres holds the
current Yjs state, history, comments, and encrypted image objects. There is no
supported way to take a document out, hand it to another deployment, keep a
portable backup, or start a new document from a curated template.

We want one container format, `.flowdoc`, that is a faithful representation of
a Lexical document rather than a lossy Markdown rendering. The same container
must serve two different jobs:

- **Template / interchange (`content`)** — document state plus the images it
  uses. No comments, no history. Comment marks are stripped. This is what a
  host shares, publishes, or ships as a starter document.
- **Backup / portability (`archive`)** — document state, images, and comments.
  History is opt-in because it dominates file size and is usually not needed to
  restore the current document. This is what an operator keeps for disaster
  recovery or migrates to another deployment.

The format is versioned, validated, and safe to accept from an untrusted
upload. It preserves custom Lexical nodes — images, host anchors, block ids,
future sealed blocks, and comment marks — instead of reducing them to prose.

## Goals

- One `.flowdoc` ZIP container with two profiles, `content` and `archive`.
- Preserve the full Lexical `SerializedEditorState`, including custom nodes and
  node state (`$` records such as `blockId` and `markIds`).
- Keep `document.json` a pure Lexical editor state. No FlowDoc metadata is
  mixed into it, so Lexical tooling and future hosts can consume it directly.
- Keep FlowDoc metadata, provenance, feature declarations, and checksums in
  `manifest.json`.
- Import as a **new** document by default: new document, asset, thread, and
  reply ids; existing block ids preserved; comment marks and image anchors
  remapped to the new ids.
- Validate every byte an import accepts: ZIP structure, paths, sizes, checksums,
  node types and versions, links, anchors, comment limits, image MIME and
  dimensions.
- Authorize `content` export with the document `read` capability and `archive`
  (and therefore history) export with the document `owner` capability; import
  with the target bucket/prefix `write` scope; audit both.
- Expose export over HTTP, multipart import over HTTP, and two MCP tools.
- Keep the format forward-compatible through an explicit `formatVersion` and a
  `requiredFeatures` list.

## Non-goals

- **Not** a Markdown replacement. Markdown stays the agent/text interchange
  format. FlowDoc is the fidelity format.
- **Not** a merge format. Importing into an existing document (`merge`) is out
  of scope. Importing over an existing document (`replace` — same key, new id,
  closing live connections like a move) is on the v1.1 roadmap and is rejected
  in v1.
- **Not** a translation export. `document_translations` are cached projections,
  not document content, and are not included.
- **Not** an encrypted archive. The ZIP and its image bytes are plaintext. An
  operator who exports a document is responsible for protecting the file.
- **Not** a live sync format. FlowDoc moves a snapshot, not Yjs updates.
- **Not** a host-anchor resolver. Refs stay opaque; the host still owns
  authorization and rendering.
- **Not** a browser UI feature in v1. The HTTP and MCP surfaces ship first; the
  sandbox and host apps can add buttons later.
- **Not** a new package. The format implementation lives in the server package;
  MCP stays a thin HTTP client.

## Container layout

A `.flowdoc` is a ZIP with this exact layout:

```text
document.flowdoc
├── manifest.json          required
├── document.json          required; pure SerializedEditorState
├── comments.json          archive only
├── history.json           archive + includeHistory only
└── assets/
    ├── <assetId>.png      one entry per included asset
    ├── <assetId>.jpg
    └── ...
```

Rules:

- No other paths are allowed. Extra files are an error, not ignored.
- No directory entries, symlinks, encrypted entries, or absolute paths.
- Paths are UTF-8, `/`-separated, no empty segments, `.` or `..`, no NUL, no
  backslash, no drive letter, at most 255 bytes.
- JSON files are UTF-8 with two-space indentation and a trailing newline.
- Images are stored (not deflated); JSON is deflated. This keeps large images
  cheap and the archive inspectable.
- Entry order is stable: `manifest.json`, `document.json`, `comments.json`,
  `history.json`, then assets sorted by path. Byte-for-byte reproducibility is
  not promised because `source.exportedAt` changes.

## Profiles

| | `content` | `archive` |
| --- | --- | --- |
| Purpose | Template / interchange | Backup / portability |
| `document.json` | yes | yes |
| Comment marks (`markIds`) | stripped | preserved |
| `comments.json` | absent | always present (may be empty) |
| `history.json` | absent | only with `includeHistory=true` |
| Image assets | referenced by the document only | every live asset for the document |
| `features.comments` | `false` | `true` |
| `features.history` | `false` | `true` only when included |
| Import result | document + images, no threads | document + images + threads (+ history if requested) |

`content` is the default for templates and sharing. `archive` is the default
for export because a backup should not silently drop comment conversations;
history remains opt-in.

## Schemas

### `manifest.json`

```json
{
  "format": "flowdoc",
  "formatVersion": 1,
  "profile": "archive",
  "source": {
    "documentId": "11111111-1111-4111-8111-111111111111",
    "bucket": "acme",
    "key": "contracts/2026/msa",
    "title": "Master services agreement",
    "createdAt": "2026-12-05T00:00:00.000Z",
    "updatedAt": "2026-12-05T01:00:00.000Z",
    "exportedAt": "2026-12-05T02:00:00.000Z",
    "revision": 42,
    "revisionSource": "history",
    "exportedBy": {"id": "user_123", "name": "Ada Lovelace"}
  },
  "lexicalVersion": "0.54.0",
  "nodeTypes": [
    {"type": "root", "version": 1},
    {"type": "paragraph", "version": 1},
    {"type": "text", "version": 1},
    {"type": "lce-image", "version": 1},
    {"type": "host-anchor", "version": 1}
  ],
  "features": {
    "images": true,
    "hostAnchors": true,
    "blockIds": true,
    "comments": true,
    "history": false,
    "sealedBlocks": false
  },
  "requiredFeatures": ["images", "hostAnchors", "blockIds", "comments"],
  "assets": [
    {
      "id": "33333333-3333-4333-8333-333333333333",
      "path": "assets/33333333-3333-4333-8333-333333333333.png",
      "mimeType": "image/png",
      "byteSize": 12345,
      "width": 800,
      "height": 600,
      "sha256": "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"
    }
  ],
  "comments": {"included": true, "file": "comments.json", "count": 2},
  "history": {"included": false, "file": null, "versions": 0},
  "checksumAlgorithm": "sha256",
  "checksums": {
    "document.json": "sha256:...",
    "comments.json": "sha256:...",
    "assets/33333333-3333-4333-8333-333333333333.png": "sha256:..."
  },
  "warnings": []
}
```

Field rules:

- `format` is exactly `"flowdoc"`.
- `formatVersion` is an integer. v1 readers accept exactly `1`.
- `profile` is `"content"` or `"archive"`.
- `source` is provenance, never an address to trust. Import never uses
  `source.bucket` or `source.key` as the destination.
- `source.documentId` is an informational UUID. It is not reused on import.
- `source.revision` is the durable revision used for the export, or `null` when
  the stored snapshot was used. `revisionSource` is `"history"` or `"stored"`.
- `lexicalVersion` is the server's pinned Lexical version. A mismatch is a
  warning unless a node version is actually unsupported.
- `nodeTypes` is the exact set of node types and maximum versions present in
  `document.json`.
- `features` declares what the container contains. `requiredFeatures` lists the
  features an importer must understand. An unknown required feature is a hard
  error; an unknown optional feature is a warning.
- `assets` is the asset index. Paths are derived from the source asset id and
  MIME extension. Ids and paths are unique.
- `comments` and `history` describe whether their files are present. A `content`
  profile must set both `included` flags to `false` and `file` to `null`.
- `checksums` covers every non-manifest file with `sha256:<64 lowercase hex>`.
  The key set must equal the actual non-manifest file set.
- `warnings` contains non-fatal export notes (for example a degraded comment
  anchor). It is capped at 100 entries of 500 characters each.

### `document.json`

A pure Lexical `SerializedEditorState`:

```json
{
  "root": {
    "type": "root",
    "version": 1,
    "format": "",
    "indent": 0,
    "direction": null,
    "children": [
      {
        "type": "paragraph",
        "version": 1,
        "format": "",
        "indent": 0,
        "direction": null,
        "textFormat": 0,
        "textStyle": "",
        "$": {"blockId": "B1k9xQ2m"},
        "children": [
          {
            "type": "text",
            "text": "See the image",
            "format": 0,
            "style": "",
            "mode": "normal",
            "detail": 0,
            "$": {"markIds": ["c-1"]}
          },
          {
            "type": "lce-image",
            "version": 1,
            "assetId": "33333333-3333-4333-8333-333333333333",
            "alt": "Signed page",
            "width": 800,
            "height": 600
          },
          {
            "type": "host-anchor",
            "version": 1,
            "anchorType": "contract",
            "ref": "crm:contract:8842",
            "label": "MSA 2026",
            "display": "inline"
          }
        ]
      }
    ]
  }
}
```

Node-state rules:

- `$` is a Lexical `NodeState` record. FlowDoc preserves unknown `$` keys
  verbatim so a future node can round-trip through an older reader that does not
  render it.
- `blockId` is preserved exactly. It matches `^[A-Za-z0-9_-]{1,64}$` and is
  unique within the document.
- `markIds` are comment thread ids. `content` strips them. `archive` preserves
  them and remaps them on import.
- No FlowDoc metadata may appear here. Provenance lives in `manifest.json`.

### `comments.json` (archive)

```json
{
  "threads": [
    {
      "id": "c-1",
      "quote": "See the image",
      "body": "This clause needs legal review.",
      "author": {"id": "user_123", "name": "Ada Lovelace", "color": "#2563eb"},
      "anchor": {"kind": "text"},
      "resolved": false,
      "createdAt": "2026-12-05T00:30:00.000Z",
      "updatedAt": "2026-12-05T00:31:00.000Z",
      "replies": [
        {
          "id": "r-1",
          "body": "Agreed.",
          "author": {"id": "user_456", "name": "Grace Hopper"},
          "createdAt": "2026-12-05T00:32:00.000Z"
        }
      ]
    }
  ]
}
```

- `documentId` and reply `threadId` are implicit; import sets them.
- `anchor` is `{"kind":"text"}` or
  `{"kind":"image","assetId":"<uuid>","x":0..1,"y":0..1}`.
- Image anchors must reference an asset in the manifest when importing a
  current archive.
- Limits: 2,000 threads, 100 replies per thread, 20 MiB total comments JSON,
  5,000-character bodies, 2,000-character quotes.

### `history.json` (archive + `includeHistory=true`)

```json
{
  "historyTruncated": false,
  "versions": [
    {
      "index": 0,
      "sourceVersionId": 41,
      "actor": {"id": "user_123", "name": "Ada Lovelace"},
      "actors": [{"id": "user_123", "name": "Ada Lovelace"}],
      "summary": "Document created",
      "createdAt": "2026-12-05T00:00:00.000Z",
      "document": {"root": {"type": "root", "children": []}}
    }
  ]
}
```

- `document` is a pure `SerializedEditorState` for that version.
- `index` is 0-based and contiguous in chronological order.
- `historyTruncated` is an optional boolean, omitted or `false` by default. A
  document with more than 200 versions exports only the latest 200, re-indexed
  contiguously from 0, and sets `historyTruncated: true`; `sourceVersionId`
  preserves each included version's original identity. The export adds a
  manifest warning — it must never fail over version count and never truncate
  silently, and `includeHistory=false` always works.
- Limits: 200 versions per file, 100 MiB total history JSON. A version count
  over 200 is an export-time truncation, not an import-time error, because
  exports never emit more than 200.
- Import rebuilds each version's Yjs state from the JSON and appends a final
  `"Imported from FlowDoc"` version containing the current document, so the
  latest history version always matches the live content. A
  `historyTruncated` file imports normally and adds a warning that older
  versions are absent from the archive.

## Import / export semantics

### Export

`GET /api/documents/:id/export?profile=archive&includeHistory=false`

1. Authorize by profile: `archive` — the default, including any history export —
   requires the document `owner`; `content` requires `read`. Out-of-scope ids
   are 404, as everywhere else; a `read`-capable actor without `owner` asking
   for `archive` gets 403.
2. Flush only this document's pending history (`HistoryRecorder.flush(documentId)`) so a recent keystroke
   burst is captured.
3. Choose the durable content:
   - latest history version state, `source.revision = version id`,
     `revisionSource = "history"`; otherwise
   - the stored document snapshot, `source.revision = null`,
     `revisionSource = "stored"`.
   If neither exists, fail with `InternalStateUnavailable` (500).
4. For `content`, strip `markIds` from every node state and include only assets
   referenced by `lce-image` nodes.
5. For `archive`, include every live asset for the document and every comment
   thread. If an image comment anchor points at a missing/soft-deleted asset,
   downgrade that thread to a text anchor and add a manifest warning. A missing
   asset referenced by the document itself is a hard error.
6. If `includeHistory=true` (archive only), fetch `maxHistoryVersions + 1`
   versions in chronological order and convert each Yjs state to JSON. If the
   document has more than 200 versions, include only the latest 200, re-indexed
   contiguously from 0, set `historyTruncated: true`, and add a manifest
   warning: the export must not fail over version count and must not truncate
   silently. `includeHistory=false` always works. Exceeding the 100 MiB
   history JSON cap still fails with `HistoryTooLarge`; the caller can retry
   with `includeHistory=false`.
7. Preflight the export size from metadata before decrypting or building
   anything: sum the document/comments/history JSON sizes and every planned
   asset's byte size. If the estimate exceeds `FLOWDOC_EXPORT_MAX_BYTES`
   (default 250 MiB, 262,144,000 bytes — independent of the 100 MiB import
   cap), fail with 413 `PayloadTooLarge` naming `FLOWDOC_EXPORT_MAX_BYTES`.
   The caller cannot shrink a document, so image-heavy documents above the
   ceiling are not backup-able until streaming export lands. Re-check the
   built archive against the same ceiling before responding.
8. Read each asset's `full` rendition, verify its SHA-256 against the asset
   metadata, and write the bytes.
9. Build the manifest, compute checksums, write the ZIP, insert an audit row,
   and respond with `application/zip`.

Comments and history are read at export time, not pinned to the document
revision. The manifest records the revision so a consumer can tell which
document content the comments describe.

v1 builds the ZIP in memory under the limits above. Streaming the archive to the
response is a later optimization; the limits keep the memory bound predictable.

`content` + `includeHistory=true` is a 400 `InvalidProfileOption`.

### Import

`POST /api/buckets/:bucket/documents/import` (`multipart/form-data`, one `file`
part plus optional `key`, `title`, `mode`, `includeHistory` fields)

1. Authorize a scope token with `write` and no `doc` claim for `:bucket`. The
   destination key must be inside the token prefix. A missing key is generated
   from the title using the same helper as bucket create. An existing key is a
   409 `KeyAlreadyExists`. The manifest's source address is never used.
2. Enforce multipart and ZIP limits while reading the upload.
3. Read `manifest.json`, validate it, then read and checksum every file it
   declares. Reject undeclared files.
4. Validate `document.json` (structure, node types/versions, block ids, links,
   anchors) and `comments.json` / `history.json` when present.
5. For every asset, verify size/SHA-256 against the manifest, then sniff and
   re-encode it with the existing `processImage` pipeline. MIME must match the
   manifest; dimensions and pixel counts must be within limits.
6. Plan the import: new document id; new asset ids; new thread and reply ids;
   block ids preserved; `assetId` and `markIds` remapped. No database writes
   happen before this plan is complete.
7. Create the document row with the new Yjs state, store the processed assets,
   insert imported comment threads/replies (preserving timestamps and resolved
   state), and insert history versions if included.
8. Append a final `"Imported from FlowDoc"` history version with the current
   state so the newest history entry always equals the live document.
9. Insert an audit row and return the new document summary, a manifest summary,
   and warnings.
10. On any failure after the first database write, compensate: delete created
    assets and their ciphertext objects, then delete the document row. Never
    leave a half-imported document visible.

`mode` defaults to `new`. `replace` and `merge` are rejected in v1 with 400
`UnsupportedImportMode`. `includeHistory` defaults to true when the manifest
contains history; false skips it and returns a warning.

### Restore semantics

Restoring a backup is an import. To restore in place, delete (or move aside)
the existing document at the destination key and import the archive there; an
existing key without the delete is a normal 409 `KeyAlreadyExists`. The
restored document gets a **new document id** — v1 accepts this id rotation
rather than blocking disaster recovery. Rotation invalidates `doc`-claim tokens
and external bookmarks that reference the old id; the operator re-issues them
after a restore, and the runbook documents the procedure. A `replace` import
mode — same key, new id, closing live connections the way a move does — is on
the v1.1 roadmap and stays rejected in v1.

## Id remapping

| Entity | v1 `new` behavior |
| --- | --- |
| Document id | New UUID. The source id is never reused, so a restore rotates the document id (accepted in v1; see Restore semantics). |
| Block ids | Preserved exactly. Validated and unique. |
| Asset ids | New UUID per asset. Document `assetId`, comment image anchors, and history image nodes are remapped. |
| Comment thread ids | New id. `markIds` in the document and in history snapshots are remapped. |
| Comment reply ids | New id. |
| Actor ids/names | Preserved as attribution metadata. The host may not resolve an actor from another deployment; the name/color still render. |
| Host anchor refs | Preserved verbatim. Never resolved or rewritten. |
| Document timestamps | New `createdAt`/`updatedAt` at import time. Comment and history timestamps are preserved. |
| Translations | Not exported. |

Mark handling details:

- Known thread ids are remapped everywhere (`document.json` and every history
  snapshot).
- Unknown but valid mark ids are preserved. They are orphan marks; the import
  returns a warning.
- Invalid mark ids (not `^[A-Za-z0-9_-]{1,64}$`) are stripped with a warning.
- Threads with no matching mark are preserved; the import returns a warning.
- `content` strips all `markIds` and never reads `comments.json`.

## Validation and security

### ZIP

- Maximum upload: `FLOWDOC_MAX_BYTES` (default 100 MiB, hard cap 250 MiB).
- Maximum export: `FLOWDOC_EXPORT_MAX_BYTES` (default 250 MiB, 262,144,000
  bytes), independent of the import cap. Both the preflight estimate and the
  built archive are checked, and the 413 message names the knob.
- Maximum entries: 600.
- Maximum total uncompressed bytes: 250 MiB.
- Maximum single entry: 100 MiB (per-file caps below are stricter).
- Maximum compression ratio per entry: 200:1.
- Reject: path traversal, absolute paths, backslashes, NUL, drive letters,
  empty segments, `.`/`..`, duplicate names, directory entries, symlinks,
  encrypted entries, compression methods other than store (0) and deflate (8),
  and entries whose actual size disagrees with the header.
- Read with central-directory metadata (`yauzl`) so encryption, method, size,
  and Unix mode are checked before decompression. Write with `yazl`.
- The reader never writes entry files to disk. Import only reads bytes into
  bounded memory.

### JSON and document state

- `manifest.json` ≤ 256 KiB; `document.json` ≤ 20 MiB; `comments.json` ≤ 20 MiB;
  `history.json` ≤ 100 MiB.
- Node count ≤ 100,000; depth ≤ 100.
- Unknown node type → 422 `UnsupportedNodeType`, naming the type.
- Unknown/incompatible node version → 422 `UnsupportedNodeVersion`, naming the
  type and version.
- Unknown required feature → 422 `UnsupportedFeature`.
- `formatVersion` other than 1 → 422 `UnsupportedFormatVersion`.
- Duplicate or malformed `blockId` → 422 `InvalidBlockId`.
- `__proto__`, `constructor`, or `prototype` keys anywhere in the state → 422
  `InvalidDocument`.
- Links: allow `http:`, `https:`, `mailto:`, `tel:`, and relative `#`, `/`, `?`,
  `./`, `../` references. Reject `javascript:`, `data:`, `vbscript:`, `file:`,
  protocol-relative `//`, control characters, and hrefs over 2,048 characters
  with 422 `InvalidLink`.
- Host anchors: anchor type ≤ 256, ref ≤ 4,096, label ≤ 4,096, no control
  characters, display `inline` or `block`. Refs are opaque and never fetched.
  On import, an invalid anchor becomes its label (inline text or a block
  paragraph) with a warning; this is the existing label fallback. On export, an
  invalid anchor is a hard `InvalidHostAnchor` error because the source is
  trusted and a backup must not silently change content.
- Image nodes: `assetId` must be a UUID present in the manifest for the current
  document; `alt` ≤ 1,024; dimensions null or positive and within the pixel cap.
- `content` strips `markIds` after validating the rest of the state.

### Images

- Assets are validated with the existing `processImage`: content sniffing via
  `sharp`, allowlisted MIME (JPEG, PNG, WebP, GIF, AVIF), metadata stripping,
  auto-orientation, `ASSET_MAX_BYTES`, and `ASSET_MAX_PIXELS`.
- Manifest SHA-256 and byte size must match the ZIP bytes before decoding.
- Manifest MIME must match the sniffed MIME. A mismatch is `AssetIntegrityError`.
- Re-encoding on import is intentional: images get new ids, new per-object
  DEKs, and fresh thumb/medium variants. The stored ciphertext need not be
  byte-identical to the file in the archive.
- SVG remains excluded.
- The archive contains plaintext image bytes. This is a deliberate portability
  trade-off; document it for operators.

### Comments and history

- Comment bodies ≤ 5,000; quotes ≤ 2,000; replies ≤ 5,000.
- Author id ≤ 200, name ≤ 80, color ≤ 32; no control characters.
- 2,000 threads, 100 replies/thread, 20 MiB comments JSON.
- 200 history versions, 100 MiB history JSON.
- Timestamps must be valid ISO 8601. Future timestamps are clamped to now with
  a warning.
- History `index` values must be contiguous from 0 and ordered chronologically.

### Authorization and audit

- Export authorization is gated by profile, and this is the v1 authorization
  model: `archive` — the default profile, including its opt-in history —
  requires the document `owner` capability; `content` requires `read`. The
  `owner` gate is a deliberate privacy gate: comments, all live assets, and
  history are bulk egress that must not be available to every reader. A
  document id outside the token scope is 404; a `read`-capable actor without
  `owner` requesting `archive` gets 403.
- Import requires a bucket/prefix `write` scope token with no `doc` claim. The
  destination key is checked against the token prefix before any write. The
  route authorizes before parsing the multipart body, so an unauthorized caller
  cannot force a large upload to be read.
- Both operations insert a `flowdoc_transfers` row with the actor, document id,
  bucket/key snapshot, profile, history flag, format version, source revision,
  byte size, and warnings. Audit failure fails the operation before a response
  is sent.

```sql
CREATE TABLE IF NOT EXISTS flowdoc_transfers (
  id               bigserial PRIMARY KEY,
  kind             text NOT NULL CHECK (kind IN ('export', 'import')),
  document_id      text NOT NULL,
  bucket           text,
  key              text,
  actor_id         text NOT NULL,
  actor_name       text NOT NULL,
  profile          text NOT NULL,
  include_history  boolean NOT NULL DEFAULT false,
  format_version   integer NOT NULL,
  source_revision  bigint,
  byte_size        bigint NOT NULL,
  warnings         jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS flowdoc_transfers_document_idx
  ON flowdoc_transfers (document_id, created_at DESC);
```

The table intentionally has no foreign key: the audit must survive a document
delete, like `document_moves`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `InvalidProfileOption` | `includeHistory` with `content`, bad query/field |
| 400 | `UnsupportedImportMode` | `replace` or `merge` in v1 |
| 400 | `InvalidTitle` / `InvalidKey` | Request validation |
| 400 | `MissingFile` | No multipart file part |
| 400 | `InvalidMultipart` | Malformed multipart request or field |
| 400 | `InvalidZip` | Not a ZIP, empty, or unreadable |
| 403 | `AccessDenied` | Import target outside the scope |
| 404 | `NoSuchKey` | Export id missing or out of scope |
| 404 | `NoSuchBucket` | Import bucket missing |
| 409 | `KeyAlreadyExists` | Import destination exists |
| 409 | `DocumentMoved` | Source moved during export |
| 413 | `PayloadTooLarge` | Upload/entry/total limit exceeded; or the export preflight or built archive exceeds `FLOWDOC_EXPORT_MAX_BYTES` (message names the knob) |
| 415 | `UnsupportedMedia` | Unsupported image MIME |
| 500 | `InternalStateUnavailable` | Export has neither history nor stored state |
| 422 | `InvalidManifest` / `InvalidDocument` | Schema failure |
| 422 | `InvalidEntryPath` / `DuplicateEntry` / `SymlinkEntry` / `DirectoryEntry` / `EncryptedEntry` / `UnsupportedCompression` / `UnexpectedEntry` / `MissingEntry` | ZIP structure failure |
| 422 | `UnsupportedFormatVersion` / `UnsupportedNodeType` / `UnsupportedNodeVersion` / `UnsupportedFeature` | Compatibility failure |
| 422 | `ChecksumMismatch` / `AssetIntegrityError` | Tampering or corruption |
| 422 | `InvalidLink` / `InvalidHostAnchor` / `InvalidBlockId` | Content safety failure |
| 422 | `InvalidComments` / `InvalidHistory` | Comment/history schema or limit |
| 422 | `HistoryTooLarge` / `CommentsTooLarge` | Section exceeds its byte cap; a history **version-count** overage never fails — it truncates with `historyTruncated: true` and a warning |

## API surface

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/documents/:id/export?profile=…&includeHistory=…` | Download a `.flowdoc` |
| POST | `/api/buckets/:bucket/documents/import` | Multipart `.flowdoc` upload |

Export response headers:

```text
Content-Type: application/zip
Content-Disposition: attachment; filename="master-services-agreement.flowdoc"
Cache-Control: no-store
X-Content-Type-Options: nosniff
X-FlowDoc-Format-Version: 1
X-FlowDoc-Profile: archive
X-FlowDoc-Revision: 42
```

The archive is plaintext (see Non-goals). The no-store/nosniff/attachment
headers plus the operator runbook's DLP warning are the approved v1 mitigations
for that egress; encrypted archives are a later addition.

Import response:

```json
{
  "document": {
    "id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "bucket": "acme",
    "key": "contracts/templates/msa",
    "address": "acme/contracts/templates/msa",
    "title": "Master services agreement",
    "createdAt": "2026-12-05T02:10:00.000Z",
    "updatedAt": "2026-12-05T02:10:00.000Z"
  },
  "manifest": {
    "formatVersion": 1,
    "profile": "archive",
    "sourceDocumentId": "11111111-1111-4111-8111-111111111111",
    "sourceRevision": 42,
    "comments": 2,
    "historyVersions": 0,
    "assets": 1
  },
  "warnings": []
}
```

Implementation note: mount these routes from a small
`packages/server/src/flowdoc-routes.ts` module so `api.ts` only gains a mount
call. Extend the OpenAPI route-coverage test to scan both modules.

## MCP tools

| Tool | Input | Behavior |
| --- | --- | --- |
| `export_flowdoc` | `documentId`, `profile?`, `includeHistory?`, `outputPath?`, `overwrite?` | Calls the export endpoint, writes the ZIP to `outputPath` (or a temp file), returns path, bytes, SHA-256, and a manifest summary. |
| `import_flowdoc` | `filePath`, `bucket?`, `key?`, `title?`, `mode?` | Reads a local `.flowdoc`, uploads it as multipart, returns the new document, manifest summary, and warnings. |

- `export_flowdoc` refuses to overwrite an existing file unless
  `overwrite=true`.
- `import_flowdoc` caps the file size before reading and uses Node's global
  `FormData`/`Blob`; the MCP package stays a thin HTTP client.
- `docs/mcp-tools.json` is regenerated; the tool count in
  `docs-http.test.ts` and `scripts/mcp-smoke.mjs` becomes 17, per the review.

## CLI

Deferred in v1. The HTTP endpoints and MCP tools cover scripted backups and
restores. If demand appears, add `npm run flowdoc -- export|import` in
`scripts/flowdoc-cli.ts` as a thin wrapper over the same HTTP client. Keeping it
out now avoids a third copy of argument parsing and auth handling.

## Versioning and compatibility

- `formatVersion` is an integer. v1 readers accept exactly `1` and reject
  anything else with `UnsupportedFormatVersion`.
- Additive fields inside v1 are allowed and ignored by older readers. Breaking
  changes require `formatVersion: 2`.
- `requiredFeatures` gates new node families. A reader must understand every
  required feature or fail. Unknown optional features produce a warning.
- `nodeTypes` declares exact types and maximum versions. A new node type in the
  editor must be added to the React extension set, the server headless set, and
  the FlowDoc `KNOWN_NODE_TYPES` map. A test asserts the last two agree.
- `lexicalVersion` is informational. A newer `lexicalVersion` is a warning if
  all nodes are understood; an unsupported node version is an error.
- `document.json` remains a pure Lexical state, so a future host can open it
  with its own editor even if it does not understand every FlowDoc feature.
- The server and React editor must register the same nodes. This invariant
  already exists for Markdown, history, and Yjs; FlowDoc makes a violation
  visible at import/export time.

Future sealed blocks: add a `sealed-block` node with a version, register it in
both editor extension sets, add it to `KNOWN_NODE_TYPES`, set
`features.sealedBlocks = true` and include it in `requiredFeatures`. Old
readers then fail clearly instead of dropping the block.

## Migration and rollout

1. Land the buckets/keys and migrations slice first. Do not branch this work
   from a tree that still has flat `/api/documents` creation.
2. Add the pure format module and its tests (no routes, no database).
3. Refactor asset upload so a preassigned asset id can be stored without
   re-processing an already validated image.
4. Add the `flowdoc_transfers` audit table to the schema/migration set.
5. Add the export service and route; update OpenAPI and API docs.
6. Add the import service, multipart route, rollback, and tests.
7. Add MCP tools, regenerate `docs/mcp-tools.json`, and update tool counts.
8. Add the FlowDoc section to `docs/API.md`, `README.md`, and the embedding
   guide; add a `smoke:flowdoc` script for a real server + Postgres + storage.
9. Run `mise run ci` and the new smoke test.

No existing document data is migrated. Exports are generated on demand, and the
audit table starts empty. Rollback is removing the routes/tools; exported files
remain valid for any reader that understands `formatVersion: 1`.

## Tests

### Unit (pure)

- Manifest: valid round-trip; wrong format/version/profile; missing checksum;
  checksum for a missing file; extra file; content with comments/history;
  unknown required feature; duplicate asset id/path; invalid MIME/path.
- ZIP: round-trip; traversal paths; absolute paths; backslashes; NUL; duplicate
  names; directories; symlinks; encrypted entries; unsupported compression;
  entry count/size/ratio limits; empty zip; truncated zip.
- Document: preserve block ids; strip `markIds` for content; remap asset ids;
  remap thread ids; preserve unknown `$` state; unknown node type/version;
  duplicate block id; unsafe link; invalid anchor export failure vs import
  label fallback; missing image asset; node/depth caps; prototype keys.
- Comments/history: valid schemas; bad anchor kind; out-of-range coordinates;
  body/quote/reply limits; thread/reply caps; invalid ids; bad timestamps;
  non-contiguous history indexes; history index order.
- Build: content and archive round-trip; checksums; assets referenced vs all
  live; missing document asset fails; missing comment asset degrades with a
  warning; history cap.
- Parse: build→parse round-trip; tampered JSON; tampered asset; tampered
  manifest; missing required entry; undeclared entry; profile/feature mismatch.
- Plan: deterministic id remapping; block ids preserved; orphan marks/threads
  warned; content strips marks; history asset/mark remapping; title/key
  defaults.
- Asset storage refactor: `storeProcessedAsset` honors a preassigned id;
  `uploadAsset` behavior is unchanged.

### HTTP

- Export: 200 ZIP headers and body; 400 `includeHistory` with content; 403/404
  scope; 403 for a `read`-only actor on `archive` and 200 for the same actor
  on `content` (D1); 413 naming `FLOWDOC_EXPORT_MAX_BYTES` when the preflight
  estimate or built archive is over the ceiling (D3); 409 `DocumentMoved`;
  500 internal state failure; audit call.
- History: a document with more than 200 versions exports the latest 200
  re-indexed from 0 with `historyTruncated: true` and a warning (D4), and
  `includeHistory=false` succeeds for the same document.
- Import: 201 response; 400 missing file/mode replace/invalid multipart; 409 key
  exists; 413 oversized upload; 400 invalid ZIP; 422 invalid
  manifest/document/checksum; 403 out-of-scope bucket; duplicate file parts
  rejected; no writes before validation; rollback after a storage failure.
- OpenAPI: every route in `api.ts` and `flowdoc-routes.ts` is documented.
- Docs: MCP tool count is 17.

### End-to-end

- Create a document with a heading, list, table, image, host anchor, block ids,
  and two comment threads (one text, one image). Export `archive`; import into a
  new bucket/key; assert new ids, preserved block ids, remapped marks/anchors,
  comments and replies present with timestamps, image bytes decode, and the
  document opens in the editor.
- Export `content` and assert no `comments.json`, no `markIds`, only referenced
  images, and a clean re-import.
- Export `archive` with `includeHistory=true`; import; assert versions are in
  order and the latest version equals the current document. A document with
  201+ versions exports 200 with `historyTruncated: true` instead of failing.
- Tamper with a byte in `document.json`; import fails with `ChecksumMismatch`
  and creates no document.

## Acceptance criteria

- A `.flowdoc` exported with `profile=content` contains no comments, no history,
  and no `markIds`; images are the ones referenced by the document.
- A `.flowdoc` exported with `profile=archive` round-trips text, lists, tables,
  images, host anchors, block ids, text and image comment threads, replies,
  resolved state, and timestamps into a new document.
- `includeHistory=true` exports history and restores it in order; the latest
  restored version matches the imported document; default export excludes it.
  A document with more than 200 versions exports the latest 200 with
  `historyTruncated: true` and a warning instead of failing, and
  `includeHistory=false` always works.
- Import always creates a new document in v1; `replace` and `merge` are
  rejected with a clear error; an existing destination key is 409 and creates
  nothing. Restoring in place rotates the document id, which v1 accepts.
- Block ids survive import; document, asset, thread, and reply ids are new;
  comment marks and image anchors point at the new ids.
- Host anchor refs survive unchanged and are never resolved; an invalid anchor
  falls back to its label with a warning.
- Unknown node types/versions, unknown required features, unsafe links,
  checksum mismatches, path traversal, symlinks, and ZIP bombs fail with clear
  errors before any database write.
- `archive` export requires the document `owner` and `content` export requires
  `read`; import requires bucket/prefix `write`; every attempt leaves an audit
  row.
- An export whose preflight estimate or built archive exceeds
  `FLOWDOC_EXPORT_MAX_BYTES` fails with a 413 naming the knob, having
  decrypted and built nothing.
- The web/MCP/OpenAPI/docs surfaces stay green; `mise run ci` and
  `npm run smoke:flowdoc` pass.

## Calls made in this design

- **ZIP + JSON, not Markdown.** Markdown remains the text/agent format;
  FlowDoc is the fidelity format.
- **One container, two profiles.** `content` for templates, `archive` for
  backups. Archive is the default export because a backup should not silently
  lose comments; history is still opt-in.
- **`document.json` is pure Lexical state.** Metadata, provenance, feature
  declarations, and checksums live only in `manifest.json`.
- **Comment marks are stripped in `content`, preserved in `archive`.** This is
  the one intentional fidelity difference between the profiles.
- **Import is `new` only in v1.** `replace` (same key, new id, closing live
  connections like a move) is on the v1.1 roadmap; `merge` is out of scope. A
  new document id avoids cross-document id collisions, makes rollback simple,
  and means restore rotates the id — accepted in v1.
- **`archive` export requires `owner`; `content` export requires `read`.** The
  backup profile carries comments, every live asset, and optional history — a
  deliberate privacy gate on bulk egress, and a breaking change to loosen
  later.
- **Deep history truncates; oversized exports refuse.** More than 200 versions
  exports the latest 200 with `historyTruncated: true` and a warning rather
  than failing; an export over `FLOWDOC_EXPORT_MAX_BYTES` (default 250 MiB)
  refuses before decrypt/build with a 413 naming the knob.
- **Block ids are preserved; document/asset/thread/reply ids are new.** Block
  ids are stable within a document and are the API's addressing model. Other
  ids are database identities and must not collide across deployments.
- **Export uses the latest history version, falling back to the stored
  snapshot.** Pending history is flushed first. This gives a durable revision
  for the manifest without opening a live room.
- **Archive includes every live asset; content includes only referenced
  assets.** A backup should not lose orphaned images; a template should not
  leak them.
- **Missing comment-asset anchors degrade to text with a warning; missing
  document assets fail.** A comment pin on a deleted image is metadata loss; a
  broken image in the document is content loss.
- **Invalid host anchors fail on export but fall back to their label on
  import.** The source is trusted; the upload is not. Refs are never resolved.
- **Unsafe links fail the import.** Silently rewriting an archive is more
  surprising than a clear rejection.
- **422 for format/content validation, 400 for request errors, 409 for
  conflicts, 413/415 for size/media.** This keeps "the upload was well-formed
  but its content is unacceptable" distinct from "the request was wrong".
- **`yauzl` + `yazl`.** The reader exposes central-directory metadata needed to
  reject symlinks, encryption, and unsupported compression before
  decompression. `fflate` does not expose enough of that metadata.
- **`multer` with memory storage and hard limits.** One file, bounded fields,
  bounded parts; the existing `express.raw` path is unchanged.
- **Separate `flowdoc-routes.ts`.** Keeps `api.ts` conflicts with the buckets
  slice small; the OpenAPI coverage test is extended to scan both modules.
- **MCP writes/reads local files.** Binary ZIPs do not belong in a text tool
  result. `export_flowdoc` writes a file and returns its path and checksum;
  `import_flowdoc` reads a local file.
- **CLI deferred.** HTTP and MCP cover automation; a CLI would duplicate them
  until there is demand.
- **The archive is plaintext.** Portability requires readable images and JSON.
  Operators must protect exported files; encryption-at-rest remains a
  server-side concern.
