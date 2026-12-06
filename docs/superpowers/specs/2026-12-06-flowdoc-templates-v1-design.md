# FlowDoc templates v1: required blocks, a reviewer sign-off, and the acceptance checklist

- **Status:** Proposed — awaiting product approval
- **Date:** 2026-12-06
- **Related:** ADR 0001 (document-scoped workflow), ADR 0012 (JWT roles),
  ADR 0013 (envelope encryption), ADR 0018 (sealed blocks, deferred),
  `docs/research/2026-12-01-flowdoc-template-samples.yaml`,
  `docs/superpowers/specs/2026-12-05-flowdoc-format-design.md`

## Intent

A CTPO can publish a pre-defined template. A user creates a document from it,
and FlowDoc seeds the template's named blocks with their instructions. Some
blocks are required and some optional. A single reviewer approves blocks, and
the document shows a Stripe-like list of what still has to happen before it can
be accepted.

The first slice deliberately stops before a workflow engine, a rules DSL, sealed
blocks, or AI checks. It makes the template, the block status, and the
acceptance checklist real and enforced. Everything else is designed for, not
built.

## Goals

- Server-owned, immutable, versioned templates, published by an authorised
  host action.
- Documents pin `template_id` + `template_version`; editing a template never
  changes an existing document.
- Instantiation seeds the declared blocks, with stable block ids and copied
  requiredness/instructions.
- Required blocks are tracked even when a user deletes or edits them.
- A single reviewer can approve a block, request changes, accept a submission,
  or return it. Authors cannot approve their own blocks.
- Block approval is tied to the content the reviewer saw, so a later edit makes
  the approval stale rather than silently valid.
- The requirements checklist and the overall document status are derived
  server-side and deterministic. The client only renders them.
- Comments are advisory by default; only a reviewer can mark one blocking.
- Anchors are opaque host references; their identity is approved, their target
  content never enters FlowDoc.
- Acceptance pins a snapshot (template version, block digests, sign-offs,
  blocking comments, checks) so "accepted" has evidence attached.

## Non-goals for this slice

- A template authoring UI. Templates are validated JSON, published by a script.
- Multi-stage or parallel approval, role-based routing, or workflow grants.
  The sign-off table is shaped to accept them later.
- Sealed blocks, per-block confidentiality, or deletion prevention.
- An expression language, CEL, or arbitrary rules. Checks are typed.
- Executing AI skills. The check contract is defined, the runtime is not built.
- Cross-document rules, scheduled transitions, spaces, or template upgrades.
- Exporting workflow metadata in `.flowdoc`. The schema is planned; the format
  bump is a follow-up.

## Decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | Templates are server-owned immutable manifests, keyed by `(template_id, version)`. Publishing creates a version; it never mutates one. | Reproducibility and ADR 0001. |
| D2 | Block content stays in Yjs; requiredness, instructions, status, sign-offs, and acceptance live in Postgres. | Content is collaborative; authority must be server-owned. |
| D3 | Instructions are template metadata rendered in editor chrome, not seeded editable text. | Editable instructions get deleted, counted in word limits, and diverge from the template. |
| D4 | Requiredness and instructions are copied into the instance at creation. | A later template version cannot change an existing document. |
| D5 | One reviewer sign-off per block in v1, stored as a row with a `stage` column. | Single mode now; multi-stage/parallel later is additive, not a migration. |
| D6 | Reviewer is a host-issued JWT role/capability; FlowDoc does not keep a reviewer directory. Authors cannot approve their own blocks. | Identity stays with the host (ADR 0001). |
| D7 | Approval hashes a canonical content projection, not raw Yjs state. Comment marks are excluded; text, formatting, images, and anchor identity are included. | Raw Yjs bytes are nondeterministic and change when a comment is added. |
| D8 | Comments are advisory. Only a reviewer can mark a comment blocking; a blocking unresolved comment drops the document out of `ready`. | Prevents comments from becoming an unreviewed second gate, while letting the reviewer assert a blocker. |
| D9 | Anchor identity is in the approval digest; anchor target content is never read. A target only gates acceptance if the host supplies a pinned version/etag. | ADR 0014 boundary; unpinned refs are informational. |
| D10 | The document status is derived. `submit`, `accept`, `return`, and `reopen` are audited events with a manifest digest. | A single status enum hides the reasons; the checklist is the explanation. |
| D11 | Checks are typed, server-evaluated, and deterministic in v1. | No rule engine until a real rule cannot be expressed (ADR 0001). |
| D12 | Deleting a required block is allowed but detected. The checklist shows "missing" and offers restore; acceptance is blocked. | Preventing deletion is ADR 0018 territory, not this slice. |
| D13 | No template upgrades in v1. A new template version applies only to new documents. | Avoids a migration/diff problem before the schema is proven. |
| D14 | Templates are bucket-scoped by default, with an explicit deployment scope for curated templates. A document may use a template from its own bucket or a deployment template. | Buckets are security namespaces (ADR 0016); a global-only registry would cross that boundary, while bucket-only would force duplication of shared templates. |
| D15 | Review is submit-first. Submission requires required blocks present, filled, and deterministic checks passing, not reviewer approval. The reviewer then approves blocks and accepts; acceptance requires every required block approved at the accepted digest. | Matches the “Stripe-like requirements before acceptance” intent and avoids making the reviewer approve drafts before the author has declared the document ready. |

## The domain model

### Template registry

```
templates(
  template_id     text NOT NULL,
  version         text NOT NULL,
  scope           text NOT NULL,      -- bucket | deployment
  bucket          text REFERENCES buckets(name) ON DELETE CASCADE,
  status          text NOT NULL,      -- draft | published | deprecated
  label           jsonb NOT NULL,     -- {en, ar}
  manifest        jsonb NOT NULL,
  manifest_hash   text NOT NULL,
  schema_version  integer NOT NULL,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  published_at    timestamptz,
  PRIMARY KEY (template_id, version),
  CHECK (
    (scope = 'bucket' AND bucket IS NOT NULL) OR
    (scope = 'deployment' AND bucket IS NULL)
  )
)
```

`template_id` is globally unique across scopes. A bucket cannot shadow a
deployment template with the same id; authors who need two bucket-local
templates with a similar purpose use distinct ids (for example
`finance/controlled-policy`). This keeps `documents.template_id` unambiguous.

Published rows are immutable. A publish script validates the manifest, computes
the hash, and inserts a new row; it refuses to overwrite an existing published
version with a different hash. Deprecating a version prevents new instances but
does not touch existing documents.

Scope rules:

- `bucket` templates are readable and usable only by callers holding a token
  for that bucket. Deleting the bucket cascades to its templates; existing
  documents keep their copied block registry and remain valid.
- `deployment` templates are readable by any authenticated caller and usable in
  any bucket. They are for single-tenant or deliberately curated content; they
  must not carry tenant-specific material.
- Publishing a `bucket` template requires authority over that bucket
  (owner/service path); publishing a `deployment` template requires the
  deployment service path. The host authorises; FlowDoc records `created_by`.
- A document move does not re-scope the template. The instance already owns its
  block rows; the original template reference remains for display and audit.
- If a bucket needs a copy of a template from another bucket, that is an
  explicit clone into its own scope, not a cross-bucket reference.

### Template manifest v1

```json
{
  "schema": 1,
  "id": "controlled-policy",
  "version": "1.0.0",
  "defaultLocale": "en",
  "label": {"en": "Controlled policy", "ar": "سياسة مضبوطة"},
  "instructions": {"en": "Complete every required section before submitting."},
  "approval": {"mode": "single", "role": "reviewer"},
  "blocks": [
    {
      "key": "purpose",
      "type": "heading",
      "level": 1,
      "label": {"en": "Purpose"},
      "required": true,
      "instructions": {"en": "State why this policy exists and who it protects."},
      "initialText": {"en": "Purpose"}
    },
    {
      "key": "scope",
      "type": "paragraph",
      "required": true,
      "instructions": {"en": "Say what is in scope and what is explicitly out."}
    },
    {
      "key": "risks",
      "type": "table",
      "required": true,
      "instructions": {"en": "One risk per row, with mitigation and owner."},
      "table": {"columns": ["Risk", "Mitigation", "Owner"]}
    },
    {
      "key": "appendix",
      "type": "paragraph",
      "required": false,
      "instructions": {"en": "Optional supporting material."}
    }
  ],
  "checks": [
    {"id": "purpose_words", "kind": "block_min_words", "block": "purpose", "min": 20,
     "message": "The purpose needs at least 20 words."},
    {"id": "scope_filled", "kind": "block_filled", "block": "scope",
     "message": "The scope is empty."},
    {"id": "risks_rows", "kind": "table_min_rows", "block": "risks", "min": 3,
     "message": "List at least three risks."}
  ]
}
```

Rules for v1:

- Block types: `heading`, `paragraph`, `bulleted-list`, `numbered-list`,
  `table`. Images and arbitrary Lexical nodes come later.
- `key` is unique within the template and is the stable position identity.
- Every block has a bilingual `label`; required blocks have `instructions`.
- `initialText` is optional; a heading defaults to its label. Lists use
  `initialItems` (an array of strings); tables use `table.columns`.
- `version` is SemVer (`MAJOR.MINOR.PATCH`). “Latest” means the highest SemVer
  among published versions in the requested scope; `published_at` is audit
  metadata, not the ordering rule.
- `defaultLocale` defaults to `en`. Labels, instructions, and initial text
  accept a string or a `{locale: string}` map; instantiation resolves the
  creation `locale` (default `defaultLocale`), then `defaultLocale`, then `en`.
- Checks reference existing block keys and, in v1, only **required** blocks.
  A check on an optional or untracked block is rejected at publish.
- Check semantics:
  - `block_present`: a live block with that id exists.
  - `block_filled`: non-whitespace text; a table needs one body row with a
    non-empty cell; a list needs one item.
  - `block_min_words`: word count of the block’s text (table cells and list
    items count).
  - `table_min_rows`: body rows with at least one non-empty cell.
  - `table_required_cells`: every body row has a non-empty cell in each named
    column (`{"columns": ["Mitigation", "Owner"]}`).
- A check is blocking by default; `severity: "advisory"` is allowed but does
  not affect acceptance.
- `approval.mode` must be `"single"`; any other value is rejected until the
  mode is implemented.

### Instance and block registry

```
documents
  + template_id       text
  + template_version  text
  + created_by        text
  + created_by_name   text

document_blocks(
  document_id     text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id        text NOT NULL,
  position_key    text NOT NULL,
  block_type      text NOT NULL,
  ordinal         integer NOT NULL,
  required        boolean NOT NULL,
  label           jsonb NOT NULL,
  instructions    jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, block_id),
  UNIQUE (document_id, position_key)
)
```

`block_id` is generated at instantiation, not declared by the template. The
same template block therefore has a different id in every document, which is
what the editor and FlowDoc export already assume.

`created_by` is the authenticated actor for a bucket-scoped JWT. When the
service token creates a template-backed document on behalf of a person, the
request must carry `author: {id, name}` and FlowDoc records it; without it the
create is rejected, because the self-approval check would otherwise compare
against `SERVICE_ACTOR`. `created_by_name` is display metadata only.

`document_blocks` describes the template positions. The live Yjs block list is
authoritative for what exists:

- An editor may create blocks that are not in the registry. They are
  **untracked**: included in the manifest digest and shown as “Additional
  blocks”, but not required and not approvable in v1. They can carry comments,
  because comment `block_id` validation checks the live block list.
- `ordinal` is the seed order. The current order is read from the live
  document; reordering changes the manifest digest but not a block’s own
  approval digest.
- Deleting a required block keeps its registry row with `present: false`.
  Restore reuses the **same `block_id`** and re-seeds the block at its template
  position. The old sign-off stays in history; the digest changes, so the block
  is `stale`/`draft` until re-approved.
- Deleting an optional block is allowed; its registry row remains with
  `present: false` and the checklist notes it without blocking acceptance.

### Sign-offs and status events

```
document_block_signoffs(
  id              text PRIMARY KEY,
  document_id     text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id        text NOT NULL,
  stage           text NOT NULL DEFAULT 'approval',
  decision        text NOT NULL,      -- approved | changes_requested
  reviewer_id     text NOT NULL,
  reviewer_name   text NOT NULL,
  content_digest  text NOT NULL,
  template_version text NOT NULL,
  reason          text,
  created_at      timestamptz NOT NULL DEFAULT now()
)
```

The current sign-off for a block is the latest row for
`(document_id, block_id, stage)`. In single mode, a unique partial index on
`(document_id, block_id, stage)` would prevent history, so history is kept and
the latest row wins. Later modes add stages; the derivation reads the stages
the template requires.

```
document_status_events(
  id              text PRIMARY KEY,
  document_id     text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event           text NOT NULL,      -- submit | accept | return | reopen
  actor_id        text NOT NULL,
  actor_name      text NOT NULL,
  reason          text,
  manifest_digest text NOT NULL,
  snapshot        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
)
```

Acceptance stores the snapshot above. A later content change is detected by
recomputing the manifest digest, not by trusting the event.

### Comments

`comment_threads` gains a latest-value cache of the blocking assertion:

```
block_id          text,             -- resolved block, null for document-level
blocking          boolean NOT NULL DEFAULT false,
blocking_marked_by text,            -- actor of the latest set/clear
blocking_marked_at timestamptz      -- time of the latest set/clear
```

Every successful set or clear also appends a row to the new append-only
`comment_blocking_events` table:

```
id          text PRIMARY KEY,
document_id text NOT NULL,
thread_id   text NOT NULL,
blocking    boolean NOT NULL,
actor_id    text NOT NULL,
actor_name  text NOT NULL,
reason      text,
created_at  timestamptz NOT NULL DEFAULT now()
```

The event table is the durable audit trail for both directions; the columns on
`comment_threads` are only the cache the requirements projection reads.
`thread_id` is stored as text without a foreign key so deleting a comment
thread does not erase its blocking history; the document foreign key still
cascades when the whole document is deleted.

The existing `quote`, `anchor_kind`, `asset_id`, `asset_x`, `asset_y`, and
`resolved` columns stay. `block_id` is supplied at thread creation and validated
against `document_blocks`; if it cannot be resolved, the thread is
document-level and cannot be marked block-specific by the client.

## Instantiation

`POST /api/documents` accepts `templateId`, optional `templateVersion`, and
optional `locale` (defaulting to the manifest’s `defaultLocale`). When a
template is present:

1. Load the published template version. If no version is given, use the latest
   published version and record it. Reject the request unless the template is
   `deployment` scoped or scoped to the document's target bucket.
2. Validate the manifest again (defence in depth).
3. Build a serialized Lexical state in manifest order. Each block gets a fresh
   `blockId`; headings carry their level; tables carry their header row;
   `initialText` seeds the first text node.
4. Convert with the existing `createYStateFromJSON` path, which already
   round-trips stable block ids and unknown `$` state.
5. In one Postgres transaction: insert the document with `template_id`,
   `template_version`, and `created_by`; insert `document_blocks`; insert the
   history-created row.
6. If anything fails, no document exists.

Without `templateId`, the current empty-document path is unchanged.

All declared blocks are seeded, required and optional alike. Requiredness
controls the checklist, not seeding. Optional blocks may be deleted without
blocking acceptance.

## Approval digest

The server computes the digest; the client never supplies the stored value.
The projection is canonical JSON, hashed with SHA-256:

```
{
  "blockId": "...",
  "type": "paragraph",
  "attrs": {"level": 1},                  // type-specific, sorted
  "text": "normalized text",              // NFC, LF line endings
  "format": [...],                        // bold/italic/etc, not comment marks
  "table": {"columns": [...], "rows": [[...]]},
  "assets": [{"id": "...", "sha256": "..."}],
  "anchors": [{"anchorType": "...", "ref": "...", "label": "...",
               "display": "inline", "pinnedVersion": "..."}]
}
```

Explicitly excluded: raw Yjs updates and client ids, node keys, `markIds` and
comment marks, selection/cursor state, comment bodies, image annotations, and
translation caches. Comment marks are excluded so adding a comment cannot stale
an approval; the text is unchanged.

A block approval is **current** only when the latest `approved` sign-off's
`content_digest` equals the digest recomputed now. If the content changed, the
block is `stale` and the previous approval remains in the audit history.

The **document manifest digest** is SHA-256 over:

```
template_id + template_version +
ordered [block_id, block_type, required, current_block_digest]
```

Reordering, adding, deleting, or editing a block changes it. Acceptance pins it.

### Optimistic concurrency

- Approve: the client sends the digest it displayed as `expectedDigest`. The
  server recomputes; a mismatch returns `409 BlockChanged`. This prevents a
  reviewer approving content they never saw.
- Submit/accept: the client sends `expectedManifestDigest`; a mismatch returns
  `409 DocumentChanged`.
- The stored value is always the server-computed digest.

## Status model

### Block status (derived)

| Status | Meaning |
| --- | --- |
| `draft` | No sign-off. |
| `approved` | Latest sign-off is `approved` and its digest matches current content. |
| `changes_requested` | Latest sign-off is `changes_requested` and its digest matches. |
| `stale` | A sign-off exists, but the content digest no longer matches. |

### Document status (derived)

Precedence, highest first:

| Status | Meaning |
| --- | --- |
| `reopened` | An `accept` exists, but the manifest digest changed afterwards or a `reopen` event was recorded after it. Sticky until a new submit or accept. |
| `returned` | The latest event is `return` and the digest still matches. Cleared by a new submit. |
| `accepted` | The latest event is `accept`; every required block is `approved` at the accepted digest; checks pass; no blocking comment is open; the manifest digest matches; no `reopen` follows. |
| `submitted` | The latest event is `submit`, the submission requirements still hold, and review is in progress. |
| `ready` | Every required block is present and filled, every blocking check passes, and no blocking comment is open. Approvals are **not** required to submit. |
| `draft` | Anything else. |

`ready` is a submission requirement result, not a stored state. `submitted`,
`accepted`, `returned`, and `reopened` are event-derived. If a submitted
document loses a submission requirement, it displays `draft` with the failing
rows; the reviewer sees that the submission is no longer valid.

Submit is allowed from `ready` with a matching manifest digest. It records the
event and the digest the author submitted. Acceptance is allowed from
`submitted`, requires every required block `approved` at the current digest,
all blocking checks passing, and no open blocking comment, and writes the
snapshot and the `accept` event in one transaction. A reviewer can approve
blocks only after submission; before submission the reviewer sees the document
but the approval action is disabled and the server rejects it.

Post-acceptance edits do not mutate the acceptance row. They change the current
manifest digest, so the derived status becomes `reopened`. Marking a blocking
comment after acceptance records a `reopen` event; resolving that comment does
not silently restore `accepted`. The author resubmits and the reviewer accepts again; a new submit
restarts review, and the new accept event carries the new manifest digest. An explicit reviewer reopen uses
the same event and is audited. This prevents a blocker from being cleared and
the document sliding back to `accepted` without a reviewer decision.

## The requirements checklist

`GET /api/documents/:id/requirements` returns the projection the UI renders:

```json
{
  "status": "draft",
  "manifestDigest": "...",
  "template": {"id": "controlled-policy", "version": "1.0.0", "label": {}},
  "summary": {
    "requiredTotal": 3,
    "requiredMet": 3,
    "requiredApproved": 1,
    "blockingComments": 0
  },
  "blocks": [
    {
      "blockId": "...", "key": "purpose", "label": {}, "blockType": "heading",
      "required": true, "present": true, "status": "approved",
      "instructions": {}, "digest": "...", "stale": false
    }
  ],
  "checks": [
    {"id": "purpose_words", "status": "pass", "message": "...", "blockId": "..."}
  ],
  "comments": [
    {"threadId": "...", "blockId": "...", "blocking": true, "resolved": false}
  ]
}
```

Each row carries an action the caller is allowed to take: open the block,
restore a missing required block, approve/request changes (reviewer only),
mark a comment blocking (reviewer only), submit, accept, or return.

The web UI adds a **Requirements** panel to the document page. It shows:

- the overall status pill;
- “X of Y submission requirements met” before submission, and “X of Y
  required blocks approved” once submitted;
- one row per required block, with instructions, its submission state, and its
  review state, plus a deep link;
- one row per check, with its message;
- blocking comments, with the quoted text;
- the primary action for the current actor: submit, approve/request changes,
  accept, or return.

The panel is a rendering of the server projection. Hiding or disabling a button
is not enforcement; every action is rechecked server-side.

## Checks and skills

### Deterministic checks (built in v1)

- Block presence, type, text length, minimum words.
- Table row count and required cells.
- Required blocks approved.
- No open blocking comments.
- Approval freshness (digest match).
- Referenced anchor identity (only when pinned).

These are pure functions of the template, the block projection, the sign-off
rows, and the comment rows. They are evaluated on demand and again at submit
and accept. The acceptance snapshot stores the results.

### External checks and skills (designed, not built)

A template may later declare:

```json
{"id": "risk_quality", "kind": "external", "checker": "risk-review",
 "blocking": false, "timeout_ms": 30000}
```

FlowDoc calls a registered checker (or enqueues a job) with the block digest,
the block content, and the requested check id. The checker returns
`{verdict: "pass"|"fail"|"unknown", evidence, checker_version, input_hash}`.
FlowDoc stores the result and shows it in the checklist.

Rules:

- External checks are advisory unless the template explicitly marks them
  blocking.
- A blocking external check needs a timeout, an `unknown` state, and a human
  override with a reason; otherwise a model outage blocks every submission.
- A skill never approves a block, resolves a comment, moves an anchor, or
  accepts a document. It produces evidence.
- FlowDoc stores the checker version, model/prompt hash where supplied, input
  digest, and timestamp.
- Checkers run outside the request path; the checklist shows `pending` while a
  result is outstanding.

### What belongs where

| Concern | Owner |
| --- | --- |
| Template registry, versions, validation, publishing | FlowDocs (host authorises) |
| Instantiation, block registry, instructions, requiredness | FlowDocs |
| Block status, sign-offs, acceptance, audit | FlowDocs |
| Deterministic checks and the checklist | FlowDocs |
| Comments, blocking flags, anchors | FlowDocs stores; host owns anchor targets |
| Identity, org roles, reviewer assignment/routing | Host |
| Notifications, escalation, reminders | Host |
| Rosters, budgets, supplier data, external facts | Host projections |
| Skill runtime, model credentials, prompt management | Host / external service |
| Legal e-signature | Host |
| Analytics and reporting | Host |

The test for the boundary: if a check can be computed from the document bytes,
the template, and FlowDoc's own rows, it belongs in FlowDoc. If it needs a
person, an organisation fact, another system, or a model, it belongs outside and
FlowDoc stores only the evidence.

## Comments and anchors in the status model

### Comments

- A comment is created with a `blockId` where possible. The server validates
  that the block belongs to the document.
- Any commenter may comment. The thread is advisory by default.
- Only a caller with the `review` capability may set or clear `blocking`. Every
  action appends to `comment_blocking_events` with the actor and timestamp;
  `comment_threads.blocking_*` only caches the latest value.
- An open (`resolved = false`) blocking thread makes `ready` false and
  acceptance impossible. It does not change any block's approval digest.
- A reviewer resolving a thread that is currently blocking clears `blocking`
  and records a `blocking = false` event (reason `resolved`) with the resolver
  as actor. A commenter resolving the same thread gets `403`; commenters may
  still resolve non-blocking threads. Un-resolving the thread only reopens the
  normal comment thread; it never restores `blocking`. An open blocker can only
  be created through the review-only blocking route.
- Deleting an unresolved blocking thread requires `review`; the delete appends
  a `blocking = false` event with reason `thread deleted`, so the audit survives
  the thread row. Commenters may delete non-blocking threads.
- Resolving the thread, or clearing `blocking`, restores readiness without a
  new approval if the content is unchanged.
- A blocking comment marked after acceptance records a `reopen` event and the
  status stays `reopened` even after the comment is resolved. The reviewer must
  accept again; clearing a blocker never restores `accepted` on its own.
- Comment quality ("does the section address this concern?") is a skill
  question. It produces evidence, never a status change.

Existing threads predate `block_id`; they remain document-level and cannot be
marked block-specific. The reviewer can still mark them blocking, in which case
they block the document, not a block.

### Anchors

- A `host-anchor` node contributes `anchorType`, `ref`, `label`, and `display`
  to the block digest. Editing, moving, adding, or removing an anchor therefore
  stales the block approval.
- The target content is opaque and never read by FlowDoc.
- If the host supplies a pinned version/etag (as part of `ref` or a future
  `anchorVersion` field), it enters the digest. If it does not, the anchor is
  informational and cannot by itself gate acceptance.
- Image annotation comments are comments: advisory unless a reviewer marks them
  blocking. Replacing the image changes the block digest through the asset
  `sha256`, so the approval stales.

## Auth and capabilities

Add:

- `DocumentRole`: `reviewer`.
- `Capability`: `review`.
- `reviewer` maps to `read`, `comment`, `review`.
- `owner` also gains `review` (an owner who is not the author may review).
- Dev wildcard remains `owner`; it gains `review` with the same author check.

Server rules:

- Approve/return/accept require `review`.
- The actor id must not equal `documents.created_by`; self-approval is rejected
  with `403 SelfApproval`.
- Submit requires `write` or `owner` on the document.
- Comment blocking requires `review`.
- The client receives the same hints; the server re-checks every action.

The host is responsible for issuing reviewer tokens and deciding who reviews
what. FlowDoc has no reviewer directory, no routing, and no notification in
this slice. Document owners cannot promote themselves to reviewer.

## API and MCP surface

HTTP:

- `GET /api/templates` — published templates visible to the caller's bucket
  plus deployment templates.
- `GET /api/templates/:id/versions/:version` — manifest and metadata; 404 when
  the template is outside the caller's scope.
- `POST /api/documents` — existing body plus `templateId`, `templateVersion`.
- `GET /api/documents/:id/requirements` — checklist projection.
- `POST /api/documents/:id/blocks/:blockId/approval` —
  `{decision, expectedDigest, reason?}`.
- `POST /api/documents/:id/submit` — `{expectedManifestDigest}`.
- `POST /api/documents/:id/accept` — `{expectedManifestDigest, reason?}`.
- `POST /api/documents/:id/return` — `{expectedManifestDigest, reason}`.
- `POST /api/documents/:id/reopen` — `{reason}` (reviewer only; also recorded
  automatically when a blocking comment is marked after acceptance).
- `POST /api/documents/:id/blocks/:blockId/restore` — re-seed a deleted
  required block from the template manifest.
- `POST /api/documents/:id/comments/:threadId/blocking` —
  `{blocking, reason?}`.

MCP exposes the same operations as tools; no separate path or authority.

## Migrations

- `0007_templates.sql` / `.down.sql` — `templates` and its indexes.
- `0008_document_workflow.sql` / `.down.sql`:
  - `documents.template_id`, `template_version`, `created_by`,
    `created_by_name`;
  - `document_blocks`, `document_block_signoffs`, `document_status_events`;
  - `comment_threads.block_id`, `blocking`, `blocking_marked_by`,
    `blocking_marked_at`;
  - indexes for checklist and latest-sign-off lookups.
- `0009_comment_blocking_events.sql` / `.down.sql` — the append-only
  `comment_blocking_events` table and its `(document_id, thread_id,
  created_at DESC)` index.

All statements idempotent; no runtime DDL. The migration tests move to nine
migrations and the rollback expectations include `0009`, then `0008`, then
`0007`.

## Failure and concurrency behaviour

- Template not found / version not published → `404 TemplateNotFound`.
- Invalid manifest → `422 InvalidTemplate` with the failing field.
- Missing required block or a failed check at submit → `409
  RequirementsNotMet` with the failing rows.
- Missing required approval, a failed check, or an open blocking comment at
  accept → `409 AcceptanceNotMet` with the failing rows.
- Digest mismatch → `409 BlockChanged` or `409 DocumentChanged`.
- Another reviewer already signed the current content → the latest sign-off
  wins; the UI shows the current decision. No lost-update silent overwrite.
- Database failure during instantiation → no document row and no partial block
  rows.
- Deleted block → `present: false`, checklist row `missing`, restore action.
- A restored block gets a new `blockId` and is `draft`; the old approval is
  history, not current.

## Testing

Unit:

- Manifest validation: unique keys, known types, required blocks with
  instructions, checks reference real blocks, unsupported approval modes.
- Digest: comment mark added/removed does not change it; text, formatting,
  table cells, asset `sha256`, and anchor `ref`/`label` do.
- Status derivation matrix: all block/document combinations, including stale,
  returned, reopened, and blocking comments.
- Author exclusion and capability checks.
- Check evaluation for every v1 kind, including missing blocks.

Postgres integration:

- Publish and read a template; refuse to overwrite a published version.
- Create from template: document + block rows + stable ids + history in one
  transaction; rollback on failure.
- Sign-off current vs stale; latest-wins.
- Acceptance snapshot and manifest digest; post-accept edit reopens.
- Blocking comment rules; resolving restores readiness.
- Migrations, rollback, idempotency.

HTTP:

- Template pinning, unknown version, invalid manifest.
- `403` self-approval, `403` missing `review`.
- `409` stale digest on approve/submit/accept.
- Checklist shape and allowed actions per actor.

Web:

- Requirements panel renders status, required rows, checks, blocking comments.
- Actions disabled for the wrong actor; server errors surface.
- Template gallery and “New from template”.

## Delivery slices

Slices 1–5 are this plan; each is shippable and independently testable.

1. **Registry and publish** — `0007`, manifest validator, publish script,
   `GET /api/templates` (bucket + deployment scope).
2. **Instantiate** — `0008` document/block tables, create-from-template,
   seeded blocks, block-ids, atomic rollback, restore action.
3. **Checklist (read-only)** — digest projection, requirements endpoint,
   editor instructions/required badges, panel.
4. **Review** — `reviewer` capability, sign-off endpoint, digest concurrency,
   author exclusion.
5. **Lifecycle** — submit/accept/return/reopen events, snapshot, derived
   status, blocking comments, reopen on post-accept change.

Post-v1, not in this plan: `.flowdoc` workflow metadata (format v2), import
policy for grants, template upgrades, and the CTPO authoring UI.

## Risks and open questions

- **Review order is submit-first (D15).** The author submits when the required
  blocks are present, filled, and checks pass; the reviewer then approves blocks
  and accepts. If this proves wrong, the alternative (pre-approval) changes the
  `ready` definition to require approvals but not the rest of the schema.
- **Per-block authorship is not tracked.** The self-approval rule compares
  against `documents.created_by`. A second editor who also holds `review` could
  approve text they wrote inside someone else’s document. If that matters, the
  slice needs per-block last-editor tracking, which is a larger change.
- **Untracked blocks** are included in the manifest digest and accepted with
  the document, but cannot be approved individually in v1. The checklist must
  show them so a reviewer does not miss added content.
- **Reviewer issuance is a host dependency.** If the host cannot issue a
  `reviewer` role quickly, the fallback is a document-scoped reviewer grant
  table; that is a larger slice.
- **Template publishing authority.** v1 publishes through the service/ops path.
  A self-service CTPO publish route needs a bucket-admin or host role that does
  not exist today; that is a follow-up, not a reason to make templates global.
- **Tenancy.** `deployment` scope is safe only when the deployment serves one
  organisation or the templates are deliberately non-tenant-specific. A
  multi-tenant deployment should use bucket scope, or add an org scope later.
- **Block types.** Tables are useful but more expensive to seed and digest than
  headings/paragraphs. If the first template does not need tables, drop them
  from slice one.
- **What counts as substantive content.** Formatting changes may or may not
  stale an approval. The digest includes formatting; if that proves noisy, the
  rule can be narrowed deliberately.
- **Instructions in print/export.** Metadata instructions do not appear in the
  exported document. If a printed template must carry them, we need a
  read-only callout node or a renderer, not editable seed text.
- **Optional block participation.** The manifest digest includes all blocks
  present at acceptance, including optional ones. Adding an optional block
  after acceptance reopens the document. This is deliberate but may be stricter
  than users expect.
- **Existing comments** have no block id; they stay document-level.
- **Template authoring.** JSON + publish script is the v1 path. The CTPO-facing
  builder is a follow-up once one real template proves the schema.
- **First pilot template.** The schema is deliberately generic; the first real
  template should be chosen before slice 2 so the block types and checks are
  exercised against something real.
