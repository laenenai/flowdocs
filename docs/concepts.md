# Concepts and architecture

This page is the mental model behind the API, templates, and editor. Read it
before authoring a template or integrating the editor; it explains why the
fields and endpoints exist.

## Packages

FlowDoc is four packages with one dependency direction:

```text
apps/flowdoc-app/web ──► packages/react (flowdoc)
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
| `packages/server` | Authentication and authorization, persistence, live rooms, tree review, templates registry, encryption | Host UI, document list routing |
| `packages/react` | Editor session: Y.Doc, provider, awareness, toolbar, comments UI, translation pane, section policy UX | Token minting, document create/list, backend anchors |
| `packages/mcp` | stdio MCP tools that call the HTTP API | Database or storage credentials |
| `apps/flowdoc-app/web` | Go app SPA: tree gallery, authoring, section review | Product contracts |

The server is the authority. The editor's policy props and the tree requirements
projection are **hints for UX**; every REST route and Hocuspocus connection
re-checks access on the server.

## Trees, sections, and templates

A **tree** is the unit users create and review. It is a content-free structure
of section nodes over one content document per node. A **section** owns a
Lexical document; its blocks, checks, review mode, and lock overrides come from
its **section type**.

A **template** is a published, immutable schema-1 tree manifest. It declares:

- section types, each owning blocks, checks, and a review mode;
- ACL roles and authoring policy;
- the initial placement graph;
- an optional pinned workflow.

Creating a tree materializes the placement graph, one content document per
node, and the section block records. The tree records the exact template id,
version, and canonical manifest hash, and keeps resolving that pin even after a
new version is published.

Key consequences:

- Templates are versioned and **immutable**. Publishing the same version and
  manifest twice is idempotent; publishing different content under the same
  version is rejected.
- Structure actions (add, rename, move, remove) are governed by the server's
  per-node `authoring` projection; clients never infer them from a role.
- Hidden nodes are omitted from a filtered snapshot, never masked. A child is
  visible only when its parent is visible.
- A tree snapshot is optimistic-concurrency controlled by
  `If-Match: "tree-<n>"`; every structural mutation advances `treeVersion`.
- Section labels and instructions are template chrome, not blocks.

The authoritative shapes are
[`packages/server/src/templates/tree-manifest.ts`](../packages/server/src/templates/tree-manifest.ts)
and the field-by-field guide is [Tree template reference](templates.md).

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

## Tree requirements and review

`GET /api/documents/:id/tree/requirements` is the reviewer-facing projection
computed from the pinned manifest, the live section content, section sign-offs,
checks, comments, and the caller's claims. It only hints at what the caller may
do; every action route re-checks its own capability.

The projection reports the tree state (`draft`, `in_review`, `accepted`,
`returned`) and, for each visible section:

- `state` (`draft`, `submitted`, `accepted`, `returned`, `changed`), the
  current digest, and the immutable submission digest;
- required blocks, check results, and lock state;
- the latest sign-off and the caller's allowed actions.

Section review lifecycle:

```text
draft ── submit ──► submitted ── accept ──► accepted
  ▲                    │                       │
  │                    └── return ──► returned │
  └──────────── reopen ────────────────────────┘
```

- **Submit** requires every required block present and every blocking check
  passing.
- **Accept** requires a submitted section at the expected digest, current
  requirements still passing, and a different principal. The submitter and the
  section's last editor cannot accept their own section (`403 SelfApproval`).
- **Return** and **reopen** require a reason.
- An edit after submission keeps the section `submitted` but makes its digest
  stale; accepting it fails with `409`. `changed` is a durable recorded
  transition, so edit-then-undo cannot restore acceptance.
- The tree aggregate is `accepted` only when every required section is
  accepted and passes its blocking checks. Tree accept/return/reopen require
  `manage_tree`.

## Section digests and locks

A section digest is a SHA-256 over the canonical projection of the section's
blocks: stable block id, type, attributes, text, inline content, list/table
structure, assets, and anchors. Comment marks and lock state are not content,
so they do not change the digest.

A section type may declare `readonly: true` blocks. A readonly block starts
locked and can be edited only after an authorised actor unlocks it:

- Unlocking requires effective `edit` on the section **and** either
  `manage_tree` or a role named in the section type's `lockOverrideRoles`.
- Lock/unlock calls the tree block-lock route and appends an audited lock event.
- A lock change invalidates acceptance even though the content digest is
  unchanged.
- Locks are a workflow control enforced by the REST/agent paths and the editor,
  not a cryptographic seal against a malicious raw Yjs client.

## Roles and capabilities

Every request carries a verified JWT in production, scoped to one `bucket`,
one folder-boundary `prefix`, and one base role. An optional `doc` claim narrows
the token to one content document. A token may also carry verified `treeGrants`:

```json
{
  "treeGrants": [
    {
      "treeId": "2e9fd023-7bee-4270-a2b2-18d630b7b041",
      "bucket": "acme",
      "prefix": "contracts/",
      "role": "reviewer"
    }
  ]
}
```

A tree grant names the tree, bucket, prefix, and role. Node capabilities are
resolved from the pinned tree ACL for that role; a section-scoped token also
binds one node and its content document. The token's `doc` claim remains the
content document while the grant names the tree. Client-supplied roles are
never trusted.

The capabilities are `read`, `comment`, `edit`, `review`, and `manage_tree`.
The built-in role conventions are:

| Capability | viewer | editor | reviewer | owner |
| --- | --- | --- | --- | --- |
| `read` | yes | yes | yes | yes |
| `comment` | no | yes | yes | yes |
| `edit` | no | yes | no | yes |
| `review` | no | no | yes | yes |
| `manage_tree` | no | no | no | yes |

Placement-level ACLs may narrow capabilities for a subtree. `owner` is the
administrative escape hatch and may resolve every capability on every node.

The resolver lives in
[`packages/server/src/templates/tree-policy.ts`](../packages/server/src/templates/tree-policy.ts)
and [`packages/server/src/templates/exact-acl.ts`](../packages/server/src/templates/exact-acl.ts).
REST content routes, the tree snapshot, and the requirements projection call the
same functions, so UI hints and enforcement cannot drift.

## Markdown and history

- **Yjs** is the live source of truth.
- **Markdown** is the human/agent interchange format: CommonMark + GFM through
  `@lexical/mdast` 0.54.0. It is lossy for editor-only state such as underline,
  colors, merged cells, and column widths.
- **History** stores full Yjs snapshots. Restoring appends a new version; it
  never deletes the old one.
- **Tree history** stores an immutable snapshot and audit event per
  `treeVersion`. Restore is owner-only, append-only, and never restores ACLs.

Whole-document Markdown import (`PUT /api/documents/:id/markdown`) applies to a
single section content document. Tree structure is changed only through the
tree authoring routes.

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
