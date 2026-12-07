# Concepts and architecture

This page is the mental model behind the API, templates, and editor. Read it
before authoring a template or integrating the editor; it explains why the
fields and endpoints exist.

## Packages

FlowDoc is four packages with one dependency direction:

```text
apps/web ──────────────► packages/react (flowdoc)
    │                         │
    │                         └── Lexical 0.54 + Yjs 13 + Hocuspocus client
    │
    ├─────────────────────► packages/server
    │                         ├── Express REST API
    │                         ├── Hocuspocus WebSocket server
    │                         └── Postgres snapshots, history, templates,
    │                             comments, translations, assets
    │
    └─────────────────────► packages/mcp ──► HTTP API
```

| Package | Owns | Does not own |
| --- | --- | --- |
| `packages/server` | Authentication and authorization, persistence, live rooms, requirements, templates registry, import/export, encryption | Host UI, document list routing |
| `packages/react` | Editor session: Y.Doc, provider, awareness, toolbar, comments UI, translation pane, section policy UX | Token minting, document create/list, backend anchors |
| `packages/mcp` | stdio MCP tools that call the HTTP API | Database or storage credentials |
| `apps/web` | Sandbox UI, dev token flow, document/template pages | Product contracts |

The server is the authority. The editor's policy props and the requirements
projection are **hints for UX**; every REST route and Hocuspocus connection
re-checks access on the server.

## Documents and templates

A **document** is a live collaborative Yjs document with a stable id and an
S3-style address `bucket/key`. Its content is stored as an encrypted Yjs
snapshot in Postgres; every edit also appends to an append-only history log.

A **template** is a published, immutable manifest: ordered blocks, sections,
required/optional flags, instructions, checks, and a pinned workflow. A document
created from a template records the template id and version and copies the
manifest's block positions into `document_blocks` with fresh, stable block ids.

Key consequences:

- Templates are versioned and **immutable**. Publishing `vendor-policy@1.0.0`
  twice with the same manifest is idempotent; publishing different content
  under the same version is rejected. Change the version.
- A document remains pinned to the version it was created from, even after a
  newer template version is published.
- Template blocks are tracked positions. Authors can add untracked blocks and
  edit tracked blocks; the requirements projection reports both.
- Section labels and instructions are template chrome, not blocks. Moving a
  block between sections changes the approval digest even when its text is
  unchanged.

## Flat and sectioned documents

FlowDoc supports two template schemas and the documents they create.

| | Schema 1 (flat) | Schema 2 (sectioned) |
| --- | --- | --- |
| `schema` | `1` | `2` |
| Block placement | Direct children of the document root | Inside ordered `SectionNode` wrappers |
| `sections` | Not allowed | Required, at least one |
| `acl` | Not allowed | Optional named section roles |
| `workflow` | Not allowed; `approval` is required | Required pinned workflow |
| Block `section` / `readonly` | Not allowed | Allowed |
| `table.initialRows` | Not allowed | Allowed |
| Digest version | `1` | `2` |
| Requirements `sections` | Empty | One entry per section |

Schema 1 is the original flat format. Schema 2 adds ordered sections, named
section ACLs, a pinned workflow, per-block instructions, read-only blocks, and
seeded table rows. The editor keeps schema-2 content inside sections: a stray
root block moves into the preceding section (or the first one) when the editor
loads it.

The authoritative shapes are
[`packages/server/src/templates/types.ts`](../packages/server/src/templates/types.ts)
and the validator in
[`validate.ts`](../packages/server/src/templates/validate.ts). The field-by-field
guide is [Template reference](templates.md).

## Live collaboration: Yjs, Hocuspocus, Postgres

The editor and server share one Yjs document per room. The room name is the
document id.

```text
Browser A ─┐
           ├─ Hocuspocus room (Yjs) ──► Postgres snapshot
Browser B ─┘        │
                    └─ history recorder ──► document_versions
Agent REST write ───┘
```

- **Transport:** Hocuspocus 4.9 over WebSocket. The client uses Yjs 13.
- **Persistence:** the Hocuspocus `Database` extension loads the encrypted
  snapshot with `getDocumentState` and stores updates with
  `updateDocumentState`. The server debounces stores at 1 s, with a 5 s maximum.
- **History:** the server coalesces updates into one version after 1.5 s of
  quiet (maximum 5 s). Each version stores a full Yjs snapshot and actor
  attribution.
- **Agent writes:** REST block operations run against the live Hocuspocus room,
  not directly against Postgres, so connected editors see the change
  immediately.
- **Read-only connections:** a connection is marked read-only when the actor
  cannot write any section. Hocuspocus then rejects document updates from that
  socket. Section-level write and block-lock enforcement happen on REST and in
  the editor.

Postgres is the correctness authority. Redis is the cross-instance
live-collaboration transport: Hocuspocus pub/sub fan-out and a heartbeat flow
through it, but no durable document state does. API readiness follows Postgres
and the schema; WebSocket readiness also follows the Redis heartbeat, and an
instance fences collaboration sockets when either dependency is unhealthy. See
[Operations — deployment shape](operations.md#deployment-shape).

## Requirements projection

`GET /api/documents/:id/requirements` returns the reviewer-facing view of a
live document. It is computed from the pinned manifest, the live block
projection, sign-offs, checks, comments, workflow state, and the caller's
claims.

The top-level shape:

| Field | Meaning |
| --- | --- |
| `status` | `draft`, `ready`, `submitted`, `accepted`, `returned`, or `reopened`. |
| `manifestDigest` | The digest the caller must echo to submit/accept. |
| `template` | `{id, version, label}` or `null` for an untemplated document. |
| `summary` | Required totals/met, required approved, blocking comments, submission readiness. |
| `sections` | Ordered sections with derived status, caller capabilities, `canUnlock`, and required progress. |
| `blocks` | One row per tracked or untracked live block: presence, status, digest, stale, sign-off, allowed actions, section, lock state, last lock event. |
| `checks` | Deterministic check results with severity and status. |
| `comments` | Thread id, block id, blocking/resolved flags, quote, and whether the caller can manage blocking. |
| `workflow` | Pinned workflow id/version and projected state. |
| `digestVersion` | `1` for flat, `2` for section-aware. |
| `reasons` | Document-level policy hints and remediations. |
| `latestSignoff` / `latestStatusEvent` | Most recent review evidence. |
| `allowedActions` | Document-level action hints. |
| `canManageBlockingComments` | Raw `review` capability for blockers, independent of self-approval hints. |

Section status is **derived** from its blocks and is never a separate gate:
submitting still requires every required block in every section. Per-block
denials are represented by absent actions plus `locked`/`canUnlock`, not by a
repeated reason string.

The projection is a hint. Every action route re-checks its own capability:

| Action | Capability |
| --- | --- |
| Read requirements | document `read` |
| Submit | `write` |
| Approve a block, accept, return, reopen | `review` (and not the author) |
| Mark/clear a blocking comment | `review` |
| Unlock/lock a read-only block | section `write` plus owner or a lock-override role |

## Digests and acceptance

A digest is a SHA-256 over canonical JSON. FlowDoc uses two levels.

**Block digest.** The canonical projection of one block: stable `blockId`,
type, attributes, text, text format, ordered inline content, list items, table
structure, assets, and anchors. In schema 2 the live `sectionKey` is included,
so moving a block to another section changes its digest even when its text is
identical. Comment marks and other non-content state are absent, so adding a
comment cannot stale an approval.

**Manifest digest.** SHA-256 over the template id, template version, and the
ordered block tuples `{blockId, type, required, digest}`. Reordering, adding,
deleting, or editing a block changes it. `digestVersion: 2` binds the ordered
section keys, section order, and block membership (and any unsectioned blocks);
section labels and instructions are chrome and do not participate.

Acceptance pins the manifest digest. The review lifecycle is:

```text
draft / ready / returned / reopened
              │ submit
              ▼
          submitted ── accept ──► accepted
              │                     │
              └──── return ────────►┘
                                    │ reopen
                                    ▼
                                reopened
```

- **Submit** requires every required block present, every blocking check
  passing, and no open blocking comment.
- **Accept** requires every required block `approved` at the current digest,
  all blocking checks passing, and no open blocking comment.
- The author cannot approve or accept their own document (`403 SelfApproval`).
- `409 BlockChanged` / `409 DocumentChanged` mean the document moved under the
  caller; re-read requirements and retry.
- `409 RequirementsNotMet` / `409 AcceptanceNotMet` include the failing blocks,
  checks, and blocking comments.
- Post-acceptance edits change the digest and derive `reopened`. They never
  mutate the acceptance row. The first mismatch is recorded durably, so an undo
  back to the accepted bytes still derives `reopened` until a new accept.
- Marking a blocking comment after acceptance appends a `reopen` event.
  Resolving it does not restore `accepted`; the author resubmits and a reviewer
  accepts again.

The workflow is pinned per document. V1 ships exactly one definition,
`flowdoc/single-review` version `1`, with transitions:

| Action | From | To |
| --- | --- | --- |
| `submit` | `draft`, `ready`, `returned`, `reopened` | `submitted` |
| `accept` | `submitted` | `accepted` |
| `return` | `submitted` | `returned` |
| `reopen` | `accepted`, `reopened` | `reopened` |

Unknown workflow ids or versions fail closed at publish and at request time
with `409 UnsupportedDefinition`. There is no silent fallback.

## Roles and capabilities

Every request carries a verified JWT in production, scoped to one `bucket`,
one folder-boundary `prefix`, and one base role. An optional `doc` claim narrows
the token to one document. The base role is a **floor**:

| Capability | viewer | commenter | editor | reviewer | owner |
| --- | --- | --- | --- | --- | --- |
| `read` | yes | yes | yes | yes | yes |
| `comment` | no | yes | yes | yes | yes |
| `write` | no | no | yes | no | yes |
| `review` | no | no | no | yes | yes |

Schema-2 templates can declare named roles in `acl`, each mapped to per-section
capabilities (`read`, `comment`, `write`, `review`). The host signs those
assignments into the token's `templateRoles` claim:

```json
{
  "templateRoles": {
    "vendor-policy": ["finance-reviewer", "legal-person"]
  }
}
```

Rules that matter:

- Named roles only **add** capabilities. They never subtract from the base
  role.
- To scope an editor to one section, mint a lower base role (`viewer` or
  `commenter`) plus the named role. Minting `editor` grants edit everywhere.
- Template ids are matched verbatim against the document's pinned `templateId`.
  They are not bucket-relative.
- The claim is bounded to 20 template ids, 32 roles per template, template ids
  up to 200 characters without control characters, and role keys matching
  `^[a-z][a-z0-9-]{0,63}$`. A malformed claim fails the token closed.
- `owner` is the administrative escape hatch: it can edit and unlock every
  section. It is not a template ACL grant.

The resolver lives in
[`packages/server/src/templates/policy.ts`](../packages/server/src/templates/policy.ts).
REST content routes and the requirements projection call the same functions, so
UI hints and enforcement cannot drift.

## Locks and read-only blocks

A schema-2 block may declare `readonly: true`. A read-only block:

1. Must seed content (`initialText`, `initialItems`, or a table) that satisfies
   its own blocking checks at publish time.
2. Starts **locked** when the document is created. `document_blocks.locked`
   copies `readonly`.
3. Is protected from editing and removal by the editor, REST block routes, and
   agent/MCP tools until an authorised actor unlocks it.
4. Is unlocked and re-locked through
   `POST /api/documents/:id/blocks/:blockId/lock` with `{locked: false|true}`.
5. Appends a `document_block_lock_events` audit row on every real change. A
   request that matches the current state is a no-op and returns no event.

Unlock authorization requires effective `write` on the block's section **and**
one of:

- base role `owner`, or
- a named role listed in the section's `lockOverrideRoles` when that list is
  present, or
- any effective editor when the section declares no override list.

The lock can be re-applied after edits. The audit history survives re-locking.

Lock state is outside the content digest. If a lock or unlock happens after an
acceptance, the projection sets `changedSinceAcceptance: true` on that block and
the document's accepted status is no longer trustworthy without review. The
content digest itself is unchanged.

> **Important limitation:** block locking is a server-owned flag enforced by
> the REST/agent paths and the editor. The live Yjs connection is gated at the
> whole-connection level (can the actor write *any* section?), not per block.
> The design to remove locked content from Yjs and store it as sealed
> server-owned content is [ADR 0018](adr/0018-locked-blocks-are-sealed.md),
> **accepted but not implemented** at this revision. Treat the current lock as
> a workflow control, not a cryptographic seal against a malicious editor
> crafting raw Yjs updates.

## Markdown, FlowDoc JSON, and history

- **Yjs** is the live source of truth.
- **Markdown** is the human/agent interchange format: CommonMark + GFM through
  `@lexical/mdast` 0.54.0. It is lossy for editor-only state such as underline,
  colors, merged cells, and column widths.
- **`.flowdoc`** is a versioned ZIP containing the Lexical
  `SerializedEditorState`, comments, optional history, and assets. It preserves
  custom nodes, anchors, block ids, and supported node state. It is the
  backup/portability format.
- **History** stores full Yjs snapshots. Restoring appends a new version; it
  never deletes the old one.

Whole-document Markdown import (`PUT /api/documents/:id/markdown`) is a flat
feature. A sectioned document rejects it with `409 SectionedDocumentImport`;
edit individual blocks instead.

## Buckets and keys

Documents have both a UUID and an address:

```text
bucket = "acme"
key    = "contracts/2026/msa"
address = "acme/contracts/2026/msa"
```

Bucket names match `^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`. Keys are NFC-normalized
UTF-8 without control characters, leading/trailing `/`, empty segments, or
`.`/`..` segments, and are at most 1024 bytes. `(bucket, key)` is unique.

A token's containment check is:

```text
scope.bucket === document.bucket
&& (scope.prefix === "" || document.key.startsWith(scope.prefix))
&& (scope.doc === undefined || scope.doc === document.id)
```

Prefixes are `""` or end in `/`, so `/contracts/` never matches
`/contracts-secret/`. Out-of-scope document lookups return `404 NoSuchKey` so a
token cannot probe another bucket.

## What is generated

- `docs/mcp-tools.json` is generated from the MCP server's real `tools/list`
  response. Regenerate with `npm run docs:mcp`; verify with
  `npm run docs:mcp:check`. Do not hand-edit it.
- `docs/openapi.json` is the source OpenAPI 3.1 document, served at
  `/openapi.json` and rendered at `/docs`.
- The MCP HTML reference is served at `/docs/mcp`; the raw manifest is served at
  `/mcp-tools.json`.
