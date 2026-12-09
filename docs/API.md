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
one role (`viewer`, `commenter`, `editor`, `reviewer`, `owner`); it may additionally carry
an optional `doc` claim narrowing it to one document and an optional
`templateRoles` claim granting named schema-2 template roles. Capabilities are
enforced by the server and by Hocuspocus, not just the UI. In `AUTH_MODE=dev` the
sandbox mints a short-lived token from `POST /api/dev/token` and uses the same
paths.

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

Comment create accepts `{id, quote, body, author?, assetId?, x?, y?, blockId?}` on
`POST /api/documents/:id/comments`; `blockId` must name a live block.

Creating at an existing key returns `409 KeyAlreadyExists` and never replaces
content. A missing key is generated as `prefix + slug(title)` with `-2`, `-3`,
… on collision. Lookup applies the token prefix and returns `404 NoSuchKey` for
a missing or out-of-scope key.

## Documents

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/health` | – | `{ ok: true }` |
| GET | `/api/documents` | – | `{ documents: DocumentSummary[] }` (deprecated alias) |
| POST | `/api/documents` | `{ key?: string, title?: string, templateId?: string, templateVersion?: string, locale?: string, author?: {id, name} }` | `201 DocumentSummary` (deprecated alias) |
| GET | `/api/documents/:id` | – | `DocumentSummary` |
| PATCH | `/api/documents/:id` | `{ title: string }` | `DocumentSummary` |
| POST | `/api/documents/:id/move` | `{ bucket?: string, key?: string }` | `DocumentSummary` |
| DELETE | `/api/documents/:id` | – | `204` |
| GET | `/api/documents/:id/markdown` | – | `{ markdown: string }` |
| PUT | `/api/documents/:id/markdown` | `{ markdown: string }` | `{ ok: true }` (`409 SectionedDocumentImport` for a sectioned document) |
| GET | `/api/documents/:id/history?limit=100` | – | `{ versions: HistoryVersionSummary[] }` |
| GET | `/api/documents/:id/history/:versionId` | – | `{ version: HistoryVersionDetail }` |
| POST | `/api/documents/:id/history/:versionId/restore` | – | `{ ok: true }` |
| GET | `/api/documents/:id/access` | – | `{ role: DocumentRole }` |
| GET | `/api/documents/:id/tree/history?limit=50&beforeVersion=42` | – | `{ versions, nextBeforeVersion }` |
| GET | `/api/documents/:id/tree/versions/:version` | – | `{ treeVersion, source, actor, createdAt, snapshot, diff }` |
| POST | `/api/documents/:id/tree/restore` | `{ version: number }` + `If-Match: "tree-N"` | `{ treeVersion, restoredFrom, noop }` |

Tree history and restore are owner-only. Restore is append-only and does not
restore ACLs. Deleting a tree container returns `409 TreeContainerDeleteNotSupported`.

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

## Templates

A template is a published manifest of required blocks, instructions, and
checks. Creating from a template seeds those blocks with stable block ids and
records the template id/version on the document. `POST /api/templates/validate`
lints raw YAML or JSON without touching the database, and `POST /api/templates`
revalidates and publishes it. Publishing requires an administrator, except
that a bucket-wide owner (empty prefix and no document narrowing) may publish
to its own bucket; deployment-wide publishing always requires an administrator.
The service/ops CLI path (`npm run templates:publish`) remains available.

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| POST | `/api/templates` | `{ source, format, scope, bucket? }` | `201 PublishedTemplate` |
| POST | `/api/templates/validate` | `{ source, format }` | `TemplateValidationResponse` |
| GET | `/api/templates` | `?bucket=` optional | `{ templates: TemplateSummary[] }` |
| GET | `/api/templates/:id/versions/:version` | – | `TemplateDetail` |
| POST | `/api/buckets/:bucket/documents` | `{ title?, key?, templateId, templateVersion?, locale?, author? }` | `201 DocumentSummary` |
| POST | `/api/documents/:id/blocks/:blockId/restore` | – | `{ blockId }` |

The caller's token selects the bucket scope; deployment-wide templates are
always included. A `bucket` query may name another bucket only for the service
token or dev wildcard; an ordinary token naming a different bucket is rejected
with `403 AccessDenied`. A template outside the caller scope returns
`404 TemplateNotFound`.

```ts
type LocalizedText = string | {en?: string; ar?: string};

type TemplateSummary = {
  id: string;
  version: string;
  scope: 'bucket' | 'deployment';
  label: LocalizedText;
  requiredCount: number;
  optionalCount: number;
};

type TemplateBlock = {
  key: string;
  type: 'heading' | 'paragraph' | 'bulleted-list' | 'numbered-list' | 'table';
  level?: number; // heading only, 1-6
  label: LocalizedText;
  required: boolean;
  instructions?: LocalizedText;
  initialText?: LocalizedText;
  initialItems?: string[]; // list blocks
  table?: {columns: string[]; initialRows?: string[][]}; // initialRows is schema 2
  section?: string; // schema 2: key of the owning section
  readonly?: boolean; // schema 2: starts locked; needs an explicit unlock
};

type TemplateCheck = {
  id: string;
  kind:
    | 'block_present'
    | 'block_filled'
    | 'block_min_words'
    | 'table_min_rows'
    | 'table_required_cells';
  block: string; // manifest block key
  min?: number;
  columns?: string[];
  message: string;
  severity?: 'blocking' | 'advisory'; // default blocking
};

type TemplateSection = {
  key: string; // slug, ^[a-z][a-z0-9-]{0,63}$
  label: LocalizedText;
  instructions?: LocalizedText;
  lockOverrideRoles?: string[]; // named roles that may unlock readonly blocks
};

type TemplateAclRole = {
  label: LocalizedText;
  // Schema-2 grants per section. `edit` and `write` are accepted spellings;
  // the normalized manifest stores `read`, `comment`, `write`, `review`.
  sections: Record<string, Array<'read' | 'comment' | 'edit' | 'write' | 'review'>>;
};

type TemplateWorkflowRef = {id: string; version: number};

type TemplateManifest = {
  schema: 1 | 2;
  id: string;
  version: string;
  defaultLocale: string;
  label: LocalizedText;
  instructions?: LocalizedText;
  // Schema 1 only.
  approval?: {mode: 'single'; role: 'reviewer'};
  // Schema 2 only: replaces `approval` with an explicit workflow, ordered
  // sections, and optional named ACL roles.
  workflow?: TemplateWorkflowRef;
  sections?: TemplateSection[];
  acl?: Record<string, TemplateAclRole>;
  blocks: TemplateBlock[];
  checks: TemplateCheck[];
};

type TemplateDetail = {
  templateId: string;
  version: string;
  scope: 'bucket' | 'deployment';
  label: LocalizedText;
  manifest: TemplateManifest;
};
```

Schema 1 is flat: blocks live at the document root and `approval` names the
single reviewer role. Schema 2 (`schema: 2`) adds ordered `sections`, an
optional `acl` of named roles, an explicit `workflow`, per-block `section` and
`readonly`, and `table.initialRows`. A block's membership is structural: moving
a block between sections changes the approval digest even when its text is
unchanged. Section labels and instructions are template chrome and never
blocks.

### Template roles claim

A host that needs section-scoped people mints named roles into the token:

```json
{
  "templateRoles": {
    "vendor-policy": ["finance-reviewer", "legal-person"]
  }
}
```

- At most 20 template ids per token and 32 roles per template id.
- Template ids are matched verbatim against the document's pinned
  `templateId`; they are not bucket-relative.
- Role keys must be slugs (`^[a-z][a-z0-9-]{0,63}$`) and must exist in the
  pinned manifest's `acl`.
- The claim is host-signed: the document server trusts it exactly as it trusts
  the base `role`. A malformed claim fails the token closed with `401`.

Base roles are a floor, not a ceiling. Giving someone `editor` grants edit on
every section regardless of `templateRoles`. To scope an editor to one section,
mint a lower base role (`viewer` or `commenter`) plus the named role; named
roles can only add grants, never subtract them.

Create from a template on the canonical bucket route
(`POST /api/buckets/:bucket/documents`) with `templateId`, optional
`templateVersion`, and optional `locale`. Omitting `templateVersion` pins the
latest published version. When a service token creates from a template it must
also send `author: {id, name}` so self-approval checks compare against the real
author. The template id, version, and author are stored on the document. The
deprecated flat `POST /api/documents` alias uses the token's own bucket.

## Review requirements and lifecycle

The server is the authority for review; the projection only hints at what the
caller may do. `GET .../requirements` requires `read`; every action route
re-checks its own capability (`write` for submit, `review` for approval,
accept, return, reopen, and comment blocking). The document author cannot
approve or accept their own document (`403`).

| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/api/documents/:id/requirements` | – | `RequirementsProjection` |
| POST | `/api/documents/:id/blocks/:blockId/approval` | `{ decision: 'approved' \| 'changes_requested', expectedDigest: string, reason?: string }` | `Signoff` |
| POST | `/api/documents/:id/blocks/:blockId/restore` | – | `{ blockId }` |
| POST | `/api/documents/:id/submit` | `{ expectedManifestDigest: string }` | `StatusEvent` |
| POST | `/api/documents/:id/accept` | `{ expectedManifestDigest: string, reason?: string }` | `StatusEvent` |
| POST | `/api/documents/:id/return` | `{ expectedManifestDigest: string, reason: string }` | `StatusEvent` |
| POST | `/api/documents/:id/reopen` | `{ reason: string }` | `StatusEvent` |
| POST | `/api/documents/:id/comments/:threadId/blocking` | `{ blocking: boolean, reason?: string }` | `{ thread }` |
| POST | `/api/documents/:id/blocks/:blockId/lock` | `{ locked: boolean, reason?: string }` | `{ blockId, locked, event? }` |

```ts
type RequirementsProjection = {
  status: 'draft' | 'ready' | 'submitted' | 'accepted' | 'returned' | 'reopened';
  manifestDigest: string;
  template: {id: string; version: string; label: LocalizedText} | null;
  summary: {
    requiredTotal: number;
    requiredMet: number;
    requiredApproved: number;
    blockingComments: number;
    submissionMet: boolean;
  };
  blocks: Array<{
    blockId: string;
    key: string | null;
    label: LocalizedText;
    blockType: string;
    required: boolean;
    present: boolean;
    status: 'draft' | 'approved' | 'changes_requested' | 'stale';
    instructions: LocalizedText | null;
    digest: string;
    stale: boolean;
    tracked: boolean;
    submissionMet: boolean;
    latestSignoff: {
      blockId: string;
      decision: 'approved' | 'changes_requested';
      reason: string | null;
      reviewerName: string;
      createdAt: string;
    } | null;
    allowedActions: RequirementAction[];
    sectionKey: string | null; // live section; null for a flat document
    readonly: boolean; // copied from the template
    locked: boolean; // server-owned latest lock state
    canUnlock: boolean; // the caller may unlock under the section policy
    // Most recent lock/unlock audit event for this block, or null.
    lastLockEvent: {
      action: 'lock' | 'unlock';
      actorName: string;
      reason: string | null;
      at: string;
    } | null;
    // True only when the document is accepted and a lock event is newer than
    // the latest acceptance; lock state is outside the content digest.
    changedSinceAcceptance: boolean;
  }>;
  checks: Array<{
    id: string;
    kind: string;
    blockId: string;
    status: 'pass' | 'fail' | 'skipped' | 'pending' | 'unknown';
    message: string;
    severity: 'blocking' | 'advisory';
  }>;
  comments: Array<{
    threadId: string;
    blockId: string | null;
    blocking: boolean;
    resolved: boolean;
    quote?: string;
    canManageBlocking: boolean;
  }>;
  sections: Array<{
    key: string;
    label: LocalizedText;
    instructions: LocalizedText | null;
    ordinal: number;
    status: 'draft' | 'in_review' | 'approved' | 'changes_requested';
    capabilities: {
      read: boolean;
      comment: boolean;
      write: boolean;
      review: boolean;
    };
    canUnlock: boolean;
    requiredTotal: number;
    requiredMet: number;
  }>;
  workflow: {id: string; version: number; state: string} | null;
  digestVersion: 1 | 2;
  reasons: Array<{
    code: string;
    message: string;
    target: 'document' | 'section' | 'block' | 'comment';
    remediation?: string;
  }>;
  latestSignoff: {
    blockId: string;
    decision: 'approved' | 'changes_requested';
    reason: string | null;
    reviewerName: string;
    createdAt: string;
  } | null;
  latestStatusEvent: {
    event: 'submit' | 'accept' | 'return' | 'reopen';
    reason: string | null;
    actorName: string;
    createdAt: string;
  } | null;
  allowedActions: RequirementAction[];
  canManageBlockingComments: boolean;
};

type RequirementAction =
  | 'open'
  | 'restore'
  | 'approve'
  | 'request_changes'
  | 'mark_blocking'
  | 'unlock'
  | 'lock'
  | 'submit'
  | 'accept'
  | 'return'
  | 'reopen';

type BlockLockResult = {
  blockId: string;
  locked: boolean;
  // Absent when the requested state already held (a no-op with no event).
  event?: {
    action: 'unlock' | 'lock';
    actorId: string;
    actorName: string;
    reason: string | null;
    createdAt: string;
  };
};

type Signoff = {
  id: string;
  documentId: string;
  blockId: string;
  stage: string;
  decision: 'approved' | 'changes_requested';
  reviewerId: string;
  reviewerName: string;
  contentDigest: string;
  templateVersion: string;
  reason: string | null;
  createdAt: string;
};

type StatusEvent = {
  id: string;
  documentId: string;
  event: 'submit' | 'accept' | 'return' | 'reopen';
  actorId: string;
  actorName: string;
  reason: string | null;
  manifestDigest: string;
  snapshot: Record<string, unknown> | null;
  createdAt: string;
};
```

Submit-first order is binding. A reviewer can approve blocks only after the
document is submitted; before that the approval action is rejected. Submit
requires every required block to be present, every blocking check to pass, and
no open blocking comment. Accept requires every required block `approved` at
the current digest, all blocking checks passing, and no open blocking comment.
`409 BlockChanged` / `409 DocumentChanged` mean the document moved under the
caller: re-read the requirements and retry. `409 RequirementsNotMet` and
`409 AcceptanceNotMet` include `details.blocks`, `details.checks`, and
`details.blockingComments` with the failing rows.

Post-acceptance edits change the manifest digest and derive status `reopened`;
they never mutate the acceptance row. The first observed mismatch is recorded
durably in `acceptance_invalidated_at`, so an undo back to the accepted bytes
still derives `reopened` until a new accept clears it. Marking a blocking
comment after acceptance appends a `reopen` event. Resolving or clearing that
comment does not restore `accepted`; the author resubmits and a reviewer
accepts again. An explicit reviewer reopen uses the same event and is audited.

Restoring a deleted template block re-seeds the pinned manifest at its registry
position with the same block id. Identical restored bytes may legitimately match
an old approval; different bytes cannot. A resolved comment thread cannot be
marked blocking; un-resolve it first. A non-empty bucket that still owns
templates returns `409 BucketNotEmpty` rather than deleting them.

`changes_requested` requires a reason. Return and reopen take a required
reason; accept's reason is optional.

### Sections, capabilities, and lock state

A schema-2 document groups its template blocks into ordered sections. The
projection returns one `RequirementSection` per section with its derived review
`status` (`draft`, `in_review`, `approved`, or `changes_requested`), the caller's
section `capabilities`, `canUnlock`, and required-block progress. Section status
is derived from its blocks and is never a separate gate: submission still
requires every required block in every section.

Each block reports its live `sectionKey` and `readonly`/`locked`/`canUnlock`.
A `readonly` block is seeded locked; its text, formatting, and removal are
protected until an actor with effective `edit` on the block's section unlocks
it. Unlocking also requires the base `owner` or a role named in the section's
`lockOverrideRoles` when the section declares an override list. `POST
/api/documents/:id/blocks/:blockId/lock` with `{ locked: false, reason? }`
unlocks; `{ locked: true }` re-locks. The route requires document `read` plus
the section edit/override check, returns `404` for an unknown document or block,
`409 NotReadonly` when the block is not `readonly`, and `422 InvalidLock` for a
non-boolean `locked`. A request matching the current state is a no-op and
returns no `event`. Real changes append an audited `document_block_lock_events`
row, returned as `event`; the history survives re-locking.

`digestVersion` is `1` for a flat schema-1 document and `2` when the manifest
digest binds section keys, order, and block membership. `workflow` names the
pinned workflow id/version and its projected state. `reasons` carries
document-level policy hints (`code`, `message`, `target`, optional
`remediation`) so a denied action can explain who can help; per-block denials
are represented by absent `allowedActions` plus `locked`/`canUnlock`.

## FlowDoc export and import

`.flowdoc` is a versioned ZIP containing a Lexical `SerializedEditorState`, not
Markdown. It preserves custom nodes, host anchors, block ids, and supported
Lexical node state. Translations are excluded. Import always creates a new
document with new document, asset, comment-thread, and reply ids; block ids are
preserved and asset/comment references are remapped.

| Method | Path | Body / query | Success |
| --- | --- | --- | --- |
| GET | `/api/documents/:id/export` | `profile=archive\|content` (default `archive`), `includeHistory=true\|false` (default `false`) | `200` ZIP bytes |
| POST | `/api/buckets/:bucket/documents/import` | multipart `file`; optional `key`, `title`, `mode=new`, `includeHistory=true\|false` (default `true`) | `201 {document, manifest, warnings}` |

The multipart file field is required and only one file is accepted. An explicit
`key` must be inside the caller's prefix and must not exist. Without a key, the
server allocates one from the title and token prefix. `mode` supports only
`new`; `replace` is not implemented. `includeHistory=true` with a `content`
export is `400 InvalidProfileOption`. On import, `includeHistory=false` skips
history present in an archive and adds a warning.

### Profiles and authorization

| Capability | `content` | `archive` |
| --- | --- | --- |
| Intended use | Templates / interchange | Backups / portability |
| Export permission | document `read` | document `owner` |
| `document.json` | yes; all comment `markIds` stripped | yes; comment `markIds` preserved |
| Images | only images referenced by the document | every live document asset |
| `comments.json` | absent | always present, possibly empty |
| `history.json` | absent | included only when `includeHistory=true` |
| Import result | new document + referenced images; no threads | new document + images + threads; optional history |

Import requires `write` on the destination bucket/prefix. A token with a `doc`
claim cannot import. Archive export includes bulk comment/asset egress and is
therefore owner-only even when history is omitted. Both directions write audit
records, including failures and denials.

Exports return `Content-Type: application/zip`, a safe attachment
`Content-Disposition`, `Cache-Control: no-store`, and
`X-Content-Type-Options: nosniff`. They also return `X-FlowDoc-Format-Version`,
`X-FlowDoc-Profile`, and `X-FlowDoc-Revision` (empty when the stored snapshot
has no history revision). No ETag or byte ranges are emitted.

**DLP warning:** exported ZIP and image bytes are plaintext. Server-side
encryption at rest no longer protects the downloaded file; handle it as a
sensitive document.

### Manifest and container

The only permitted entries are `manifest.json`, `document.json`, optional
`comments.json` and `history.json`, and the indexed `assets/` files. JSON is
UTF-8 with SHA-256 checksums for every non-manifest entry. The importer rejects
unexpected paths, duplicates, unsafe paths, directories, symlinks, encrypted
entries, unsupported compression, invalid metadata, and checksum mismatches.

A minimal archive manifest has this shape:

```json
{
  "format": "flowdoc",
  "formatVersion": 1,
  "profile": "archive",
  "source": {
    "documentId": "11111111-1111-4111-8111-111111111111",
    "bucket": "default",
    "key": "contracts/msa",
    "title": "Master services agreement",
    "createdAt": "2026-12-05T00:00:00.000Z",
    "updatedAt": "2026-12-05T01:00:00.000Z",
    "exportedAt": "2026-12-05T02:00:00.000Z",
    "revision": null,
    "revisionSource": "stored",
    "exportedBy": {"id": "user_123", "name": "Ada Lovelace"}
  },
  "lexicalVersion": "0.54.0",
  "nodeTypes": [
    {"type": "root", "version": 1},
    {"type": "paragraph", "version": 1}
  ],
  "features": {
    "images": false,
    "hostAnchors": false,
    "blockIds": true,
    "comments": true,
    "history": false,
    "sealedBlocks": false
  },
  "requiredFeatures": ["blockIds", "comments"],
  "assets": [],
  "comments": {"included": true, "file": "comments.json", "count": 0},
  "history": {"included": false, "file": null, "versions": 0},
  "checksumAlgorithm": "sha256",
  "checksums": {
    "document.json": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "comments.json": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  },
  "warnings": []
}
```

`source` is provenance only; it never chooses the import destination. An
unknown required feature or unsupported format/node version is rejected.
Unknown optional features produce warnings. When history export exceeds the
configured version limit (default 200), only the latest versions are included,
`historyTruncated` is set, and a manifest warning records the truncation.

### Limits, idempotency, and quotas

All limit values are positive integers read at server startup. The main
operator defaults are:

| Environment variable | Default | Purpose / hard cap |
| --- | ---: | --- |
| `FLOWDOC_MAX_BYTES` | 100 MiB | Multipart import archive bytes; maximum 250 MiB |
| `FLOWDOC_EXPORT_MAX_BYTES` | 250 MiB | Built export estimate and response; independent of import, maximum 1 GiB |
| `FLOWDOC_MAX_ENTRIES` | 600 | ZIP entries |
| `FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES` | 250 MiB | Aggregate uncompressed ZIP bytes; maximum 500 MiB |
| `FLOWDOC_MAX_ENTRY_BYTES` | 100 MiB | One ZIP entry |
| `FLOWDOC_MAX_DOCUMENT_BYTES` | 20 MiB | `document.json` |
| `FLOWDOC_MAX_MANIFEST_BYTES` | 256 KiB | `manifest.json` |
| `FLOWDOC_MAX_COMMENTS_BYTES` | 20 MiB | `comments.json` |
| `FLOWDOC_MAX_HISTORY_BYTES` | 100 MiB | `history.json` |
| `FLOWDOC_MAX_ASSETS` | 200 | Asset entries |
| `FLOWDOC_MAX_COMMENT_THREADS` | 2,000 | Comment threads |
| `FLOWDOC_MAX_REPLIES_PER_THREAD` | 100 | Replies per thread |
| `FLOWDOC_MAX_HISTORY_VERSIONS` | 200 | Exported history versions |
| `FLOWDOC_MAX_DOCUMENT_NODES` / `FLOWDOC_MAX_DOCUMENT_DEPTH` | 100,000 / 100 | Per-document node count and nesting |
| `FLOWDOC_MAX_COMPRESSION_RATIO` | 200 | ZIP expansion ratio |
| `FLOWDOC_IMPORT_CONCURRENCY` / `FLOWDOC_EXPORT_CONCURRENCY` | 1 / 2 | Active transfers; maximum 4 / 8 |
| `FLOWDOC_MAX_TOTAL_NODES` | 500,000 | Nodes across document + history; maximum 2,000,000 |
| `FLOWDOC_MAX_WARNINGS` | 1,000 | Aggregate warnings; maximum 10,000 |
| `FLOWDOC_MAX_TOTAL_PIXELS` | 80,000,000 | Aggregate image pixels; maximum 200,000,000 |
| `FLOWDOC_MAX_DECRYPTED_BYTES` | 512 MiB | Decrypted import working set; maximum 1 GiB |
| `FLOWDOC_MAX_REQUEST_MS` | 120,000 | Import request duration; maximum 600,000 |

Export preflights metadata before decrypting image content and checks the built
archive before responding. v1 builds archives in memory. Documents above the
export ceiling cannot be exported until a later streaming implementation;
lowering the import ceiling does not change the independent export ceiling.

Import accepts `Idempotency-Key` matching `[A-Za-z0-9._:-]{1,128}`. For one
actor, replaying the same key, archive, and destination returns the already
ready document. Reusing the key for different bytes, another destination, or an
in-progress import returns `409 KeyAlreadyExists`. Failed imports may be retried
with the same key after cleanup. `X-Request-Id` with the same safe character
set correlates the audit row; otherwise the server generates one.

Quotas are per actor over a rolling hour: **10 imports** and **30 exports**.
Attempts count toward the quota; additional quota-denial rows do not
recursively extend it. Exceeding either returns `429 RateLimited` with
`Retry-After` in seconds. A full timed-out concurrency queue returns
`503 ServiceUnavailable`, also with `Retry-After`.

### Errors

Errors retain the standard `{error, code}` JSON shape. Common responses are:

| Status | Codes / meaning |
| --- | --- |
| `400` | `InvalidProfileOption`, `UnsupportedImportMode`, `InvalidTitle`, `InvalidKey`, `MissingFile`, `InvalidMultipart`, `InvalidZip`, malformed container paths/entries |
| `401` / `403` | Missing or invalid credentials; `AccessDenied` for insufficient role/scope |
| `404` | `NoSuchKey` or `NoSuchBucket`; out-of-scope document ids remain `404` |
| `409` | `KeyAlreadyExists` (including idempotency conflicts) or `DocumentMoved` during export |
| `413` | `PayloadTooLarge`, `HistoryTooLarge`, or `CommentsTooLarge`; the message names the applicable limit |
| `415` | `UnsupportedMedia` for an invalid or unsupported image |
| `422` | Semantic validation and integrity failures, including `InvalidManifest`, `InvalidDocument`, `ChecksumMismatch`, `AssetIntegrityError`, `InvalidComments`, `InvalidHistory`, unsupported features/node versions, and invalid links/anchors/block ids |
| `429` | `RateLimited`, with `Retry-After` |
| `500` | `InternalStateUnavailable` or `InternalError` |
| `503` | `ServiceUnavailable` when no concurrency slot becomes available, with `Retry-After` |

See the [operator runbook](runbooks/flowdoc-import-export.md) for restore,
failed-import cleanup, retention, RPO/RTO, and incident procedures.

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
log. A restore refuses to replace a sectioned document with a flat state
(`409 SectionStructureMismatch`) and refuses to change a currently locked block
(`409 LockedBlockRestore`, naming the blocks to unlock first). Unlocking is
audited, so the restore path never bypasses it.

## Blocks

Blocks are the addressable root children of a flat document and the addressable
children of each `SectionNode` wrapper in a sectioned document. They have stable
ids from Lexical's `BlockIdExtension`. Section wrappers are structural and are
never returned as blocks. All block operations run against the live Hocuspocus
room, so connected editors see changes immediately.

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
the end. On a sectioned document "the end" is the end of its last section, so a
root-level block is never created; on a flat document it is the document root.
Replacing a block with Markdown that produces multiple blocks replaces the old
block with all of them. Deleting the last block leaves an empty paragraph.

Whole-document Markdown import (`PUT /api/documents/:id/markdown`) is a flat
feature. A sectioned document keeps its section wrappers and rejects the route
with `409 SectionedDocumentImport`; edit individual blocks instead. Export on a
sectioned document renders each section label as a Markdown heading (`##`), while
a flat export is unchanged.

Markdown is CommonMark + GFM (tables, task lists, strikethrough) through
`@lexical/mdast` 0.54.0. Markdown import is lossy for editor-only features such
as underline, colors, merged table cells, and column widths.

## Translations

Translations are a cached, read-only projection of the document's addressable
blocks (inside sections too). They are not stored in the source Yjs document. A snapshot is keyed by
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
| POST | `/api/documents/:id/comments/:threadId/blocking` | `{ blocking: boolean, reason?: string }` | `{ thread }` |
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
  blockId: string | null; // optional template block association
  blocking: boolean;
  blockingMarkedBy: string | null;
  blockingMarkedAt: string | null;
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

Marking a thread blocking requires `review` and is audited; the route accepts
an optional template `blockId` when creating a thread. Resolving a blocking
thread clears the blocker and also requires `review`. A blocker is sticky in
the workflow: clearing it does not restore an earlier acceptance.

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
