# Decision log — Lexical collaboration MVP

**Date:** 2026-12-04
**Status:** MVP built and verified
**Owner:** CTO/product decision, implemented in one session

This log records the product and architecture calls made while turning the
original sandbox request into a standalone collaboration product: a server, a
reusable React editor, an MCP server for agents, and a sandbox app.

> The substantive decisions below are now recorded as architecture decision
> records in [`docs/adr/`](adr/README.md). This log remains the chronological
> MVP narrative and the source for their context.

## D1. Product shape: four packages, not one app

**Decision:** Build an npm workspace with:
- `packages/server` — standalone HTTP + Hocuspocus server
- `packages/react` — reusable `<CollaborativeEditor>`
- `packages/mcp` — stdio MCP server for agents
- `apps/flowdoc-app/web` — Go app SPA client (the former `apps/web` sandbox was retired in the tree v1 reset)

**Why:** The user explicitly wants the server and editor reused by other
projects, plus agents through MCP. A single app would have made the component
and server boundaries accidental. The workspace makes dependency direction
explicit and lets each package build independently.

**Trade-off:** More package manifests and build configuration than a sandbox
needs. Acceptable because reuse is a product requirement, not a nice-to-have.

## D2. Adopt Lexical's experimental extension path (option B)

**Decision:** Use `LexicalExtensionComposer`, `CollaborationPluginV2__EXPERIMENTAL`,
`BlockIdExtension`, and `MarkStateExtension`.

**Why:** The extension API is the direction Lexical is actively documenting and
migrating toward. More importantly, block IDs are required for safe agent edits,
and `MarkStateExtension` is the right foundation for comments. The stable v1
path would have forced a second editor rewrite later.

**Guardrails:** Experimental APIs are hidden behind the package's stable public
props (`documentId`, `collabUrl`, `user`, etc.). Exact Lexical versions are
pinned. The server registers the same extensions as the client.

**Trade-off:** Experimental API churn. Mitigated by the wrapper boundary and
conformance smoke tests.

## D3. Keep Hocuspocus + Yjs 13 for the MVP

**Decision:** Do not migrate to Yjs 14 `@lexical/y` now.

**Why:** `@lexical/y` peers on `@y/y@14.0.0-rc.29`; Hocuspocus 4.9 peers on
`yjs@^13.6.8`. They cannot share a document or transport. Moving to Yjs 14 means
replacing Hocuspocus with a Yjs 14 relay — a separate project with its own
migration and schema-versioning story.

**Consequence:** Server-side seed and Markdown conversion use `@lexical/yjs`
(Yjs 13) headless bindings. This is a deliberate bridge, not the final
collaboration transport.

## D4. Block IDs are the public addressing model

**Decision:** Agents and the API address blocks by stable `blockId`, not by
array index.

**Why:** Indexes are unsafe under concurrent human edits; block IDs are stable
through edits, moves, and agent operations. This is the main reason option B
was worth it. The MCP surface never exposes positional indexes as an editing
key.

**Trade-off:** A document created before block IDs (or a malformed import) may
need positional/derived IDs. Lexical handles that on load; the API exposes the
resulting IDs.

## D5. Markdown as the agent interchange format

**Decision:** Use `@lexical/mdast` (CommonMark + GFM) for document and block
import/export. Agents read and write Markdown; block exports preserve heading,
list, and table syntax.

**Why:** Markdown is the lowest-friction format for LLM tools and humans. GFM
tables matter because the editor supports tables. `@lexical/markdown` is the
stable fallback, but it lacks mdast's GFM/table coverage and extension model.

**Trade-off:** `@lexical/mdast` is experimental and Markdown is lossy for
underline, colors, merged cells, column widths, and other editor-only state.
The Yjs state remains the source of truth.

**Implementation note:** `$convertToMarkdownString(node)` exports a node's
children, so a heading loses its `#`. Block export uses a selection covering
the block instead. This is covered by the MCP smoke test.

## D6. Server seeds initial content

**Decision:** Every new document is created with a server-generated Yjs state
containing one empty paragraph.

**Why:** Client-side bootstrapping races: two clients opening a new document at
the same time can both insert a paragraph, leaving a duplicate. The server is
the single seeder.

**Trade-off:** Server creation depends on the headless Lexical extension set
staying in sync with the client's node set. Documented in the code.

## D7. One Postgres table, UPDATE-only snapshots

**Decision:** `documents(id, title, state, created_at, updated_at)`. Hocuspocus
stores only `UPDATE state = ... WHERE id = ...`.

**Why:** The smallest useful persistence model. UPDATE-only means a late
debounced store cannot resurrect a document deleted through the API. Document
content still has one current snapshot here; the separate append-only version
log in D17 adds history without changing the live-room write path.

## D8. Agent writes go through the live Hocuspocus document

**Decision:** REST block/Markdown writes open a Hocuspocus direct connection,
bind a headless Lexical editor to the live `Y.Doc`, apply the change, and
broadcast it. Writes are serialized per document with an in-process lock.

**Why:** Writing only the Postgres snapshot would leave connected humans stale
and could lose the next autosave. The direct connection keeps agents in the
same CRDT room as people. The lock prevents two headless bindings from
interleaving imports on one document.

**Trade-off:** Single-process only. Horizontal scaling needs a shared lock or
optimistic concurrency plus Redis (or equivalent) for Hocuspocus fan-out.

## D9. No auth in the MVP, but a real seam

**Decision:** `getDevUser()`, `getRequestUser()`, `parseActorToken()`, and
`assertDocumentExists()` in `server/src/auth.ts` are the only identity/access
checks. Browser and API callers supply an actor id/name/color; Hocuspocus
receives the same values as an opaque JSON token.

**Why:** The product brief explicitly said no security for now, but history is
only useful if changes are attributed. A seam is still worth the 40 lines:
replacing the opaque actor values with a signed session and per-document
permission check should not require touching every route and socket handler.

**Known risk:** Actor values are self-asserted, and anyone who can reach the
server and knows a document UUID can read or edit it. Do not expose this MVP
publicly.

## D10. MCP is a thin client of the HTTP API

**Decision:** The MCP server uses the same REST API as the web app; it never
touches Postgres or the Yjs room directly. Transport is stdio.

**Why:** One policy boundary. Auth, permissions, validation, and live-update
behavior stay in the server. Stdio is the simplest MCP transport to run locally
inside an agent host. HTTP MCP can be added later without changing tool
semantics.

**Trade-off:** Agents need the server running. A future hosted MCP endpoint
would require transport and auth work, not a rewrite of the tools.

## D11. Ports: 5434, 3000, 1234, 5173

**Decision:** Postgres host port is `5434`, not the initial `5433`.

**Why:** `5433` was already bound by another Docker container on this machine.
Changing the host port avoids killing someone else's service. Container-internal
Postgres remains `5432`. `npm run db:up` uses `--wait`, so the server does not
race a cold database.

## D12. Comments are an injected adapter, not hard-wired to the editor server

**Decision:** The React package exposes a `CommentsAdapter` interface plus
`useComments` and a ready-made `createHttpCommentsAdapter`. The component
accepts `comments: {adapter, author, pollIntervalMs?}`. The sandbox implements
the default adapter against Postgres-backed `/api/documents/:id/comments`, but
a host can point the same editor at a completely different comments service.

**Why:** Comment data has different access-control, retention, and query needs
from the CRDT document. Coupling it to the collaboration server would force
every consumer to use our schema. The adapter keeps the editor generic and lets
hosts add auth, moderation, notifications, or a third-party store without
forking the component.

**How it works:** The Lexical document stores only the thread id as a mark
(`MarkStateExtension`). `adapter.create` receives that id before the mark is
finalized, so the mark and the persisted thread cannot drift. Resolving a
thread updates the adapter and hides its highlight via `isMarkIDShown`; the ids
stay in the document, so reopening is free. Deleting a thread removes both the
row and the mark.

**Highlighting:** Unresolved marks render with `theme.mark` / `theme.markOverlap`
(amber wash, denser overlap). Hovering a thread card, quote, or gutter badge
temporarily adds `lce-comment-mark--active` to that thread's leaves. Resolved
threads remain hidden because `isMarkIDShown` excludes them.

**Trade-off:** The adapter is responsible for consistency if the mark is
created and the create call fails; the MVP keeps the composer open for retry and
removes the mark on cancel. Comment data is not live-synced by Yjs; the panel
fetches on mount, after mutations, and optionally on a poll interval.

## D13. Block gutter and table actions are overlays

**Decision:** The editor ships a Notion-style left gutter built as a React
overlay, not as Lexical nodes. It shows a block-type insert menu, drag-to-reorder
on hover or focus, and an open-comment badge per block. A separate overlay
provides table actions (add/delete row and column) when the caret is in a table.

**Why:** The gutter must not enter the document model: making controls
collaborative nodes would add CRDT noise, serialization, and undo history for
pure UI. Measuring block DOM elements and rendering buttons in the margin keeps
the document clean and lets the host hide the gutter with
`showBlockGutter={false}`. Comment counts come from the ids already stored by
`MarkStateExtension`, so the gutter needs no second source of truth. Table
actions use the existing `@lexical/table` selection APIs and stay out of Yjs.

**Trade-off:** The overlay depends on DOM measurement. It re-measures on editor
updates, container resize, and window resize; if a host puts the editor in an
unusual scroll container, the measurement code may need a scroll hook. Drag
and drop is top-level block reordering, not intra-list or multi-block
selection.

## D14. Dev-first Docker, optional full stack

**Decision:** Default development uses Postgres in Docker and the Node/Vite
processes on the host. A `server` service and a root `Dockerfile` exist behind
the `full` Compose profile.

**Why:** Fast hot reload for the editor. The Docker path proves the server is
deployable without making every frontend change wait on an image rebuild.

## D15. Verification is executable, not a claim

**Decision:** Ship five checks:
- `npm test -w @lexical-collab/server` — seed and Markdown unit tests
- `npm run smoke:collab` — two Hocuspocus clients, sync, persistence, unknown-room rejection
- `npm run smoke:history` — actor attribution, preview, restore, append-only log
- `npm run smoke:mcp` — 11 MCP tools, create/insert/read/replace/delete by block ID
- `npm run e2e` — Playwright: two users, real-time sync, presence, Markdown export/import, reload persistence, table insertion + actions, floating toolbar, block menus, inline comments, gutter, history, side-by-side translation, Arabic RTL pane

**Why:** The failure modes that matter are cross-process and cross-client. Unit
tests alone would not catch a broken room auth check or a stale snapshot.

## D16. Component styles are namespaced and bundled

**Decision:** All editor CSS is `lce-` namespaced. The built package emits
`dist/index.css` and auto-imports it.

**Why:** A reusable component must not leak generic selectors like `.toolbar` or
`.editor` into a host app. Auto-import keeps the sandbox and external consumers
from forgetting styles; the separate `styles.css` export remains available for
bundlers that prefer explicit imports.

## D17. History is an append-only Yjs snapshot log

**Decision:** Add a `document_versions` table (`document_id`, actor, actor set,
summary, Yjs state, timestamp). Hocuspocus `onChange` records a snapshot after
1.5 s of quiet (5 s maximum), and the API exposes list, preview, and restore.
Versions are never overwritten or deleted when a document is restored.

**Why:** Users asked “who changed what, when” and needed a restore point. A
snapshot per coalesced burst is simple, correct with the CRDT, and independent
of the editor's undo stack. The summary is computed by diffing block ids and
text between consecutive snapshots, which matches the block-addressing model
and is readable without a character-level diff engine. A snapshot is captured
at change time because Hocuspocus unloads a room as soon as its last connection
closes; a timer that read the live document later would see a destroyed room.

**Trade-off:** Storing a full Yjs state per version grows faster than storing
incremental updates. Coalescing keeps the row count low, but a production
system should add retention, compaction, or periodic checkpoints. The summary
is block-level, so “edited 1 block” does not say which words changed.

## D18. Playground-style editing affordances are portal overlays

**Decision:** Add four Lexical-playground-inspired affordances: a floating
selection toolbar (bold, italic, underline, strikethrough, code, link, comment),
an inline comment composer anchored to the selection, a shared block-type menu
in the toolbar and gutter `+`, and a table action bar for row/column changes.
All floating UI renders through a `react-dom` portal to `document.body` with
`position: fixed`; none of it enters the Yjs document.

**Why:** These controls cut mouse travel and make the editor feel like a modern
block editor without changing the collaboration or comments data model. Keeping
them as overlays means agents, Markdown export, and history see only real
document content. The inline composer reuses the existing `pendingComment`
lifecycle, so the mark and the persisted thread still share one client-generated
id.

**Trade-off:** Portals live outside `.lce-root`, so each floating component
carries fallback copies of the `--lce-*` variables and must clamp itself to the
viewport. Focus restoration and outside-click dismissal are per-overlay
responsibilities. The inline composer is anchored at selection time and does
not follow the text if the page scrolls while it is open.

**RTL:** The content editable uses `dir="auto"`; paragraphs, headings, quotes,
and list items use `unicode-bidi: plaintext`; table cells and comment quotes use
logical `start` alignment. Arabic and mixed-direction text render correctly,
while the gutter/overlay chrome remains visually LTR.

## D19. Translation is a cached block projection, not a second Yjs document

**Decision:** Ship translation as a server-owned, read-only projection of the
document's top-level blocks. The React package exposes `TranslationAdapter`,
`createHttpTranslationAdapter`, `TranslationPane`, and
`SideBySideTranslation`; the sandbox adds a **Side by side** toggle on the
document page. A `document_translations` row stores `language`,
`source_hash`, `source_language`, `provider`, and `[{blockId, markdown}]`; no
translated text enters the source Yjs document.

**Why:** Two languages have different text, so the target belongs in separate
state, not in the source CRDT. Keying by stable block id lets blocks move and
lets unchanged blocks reuse their cached translation. The source hash covers
the current source blocks, source language, and provider, so changing provider
or language invalidates cleanly while reordering does not re-translate. `POST
/api/documents/:id/translations/:language` computes the changed blocks and
sends only those to the provider; `GET` returns the cached snapshot for the
pane. Keeping the target read-only means there is no source/target merge
problem in this phase, and a failed provider call leaves the previous snapshot
intact instead of partially overwriting it.

**Live strategy:** `SideBySideTranslation` loads the cached snapshot at mount.
The first `onDocumentChange` is the initial collaborative sync, so it only
loads the cache and does not trigger a provider call. Later source changes,
while **Live** is on, re-translate after 800 ms of quiet; **Translate** forces
an immediate refresh. The E2E verifies the mock provider produces `[ar]` blocks
and that the Arabic pane is `dir="rtl"`.

**Phase 3 gate:** Editable translated documents are blocked until a conflict
policy exists: source-of-truth with target suggestions, per-language documents
with manual merge, or CRDT-per-language with translation as a proposal. Until
one option is chosen, the target pane stays read-only and translation never
writes to the source document.

**Trade-off:** A cached snapshot can be stale until the next change or manual
refresh. One row per `(document, language)` stores only the latest projection,
not translation history. A production provider needs cost controls, rate
limits, and key management; the HTTP provider currently sends changed blocks
and a bearer key from server env.

## D20. FlowDoc is a Lexical-state ZIP with two profiles

**Decision:** Add `.flowdoc` as a versioned ZIP containing a pure Lexical
`SerializedEditorState`, a manifest, and assets. It is not a Markdown format.
The `content` profile supplies template/interchange exports and strips comment
marks; the `archive` profile keeps comments for backup/portability and includes
history only on explicit request. Both profiles preserve custom nodes, opaque
host-anchor refs, block ids, and supported node state.

**Why:** Markdown remains the low-friction agent format but cannot faithfully
round-trip images, comments, anchors, block ids, or editor-only state. One
container serves curated templates and restorable backups without making
Markdown lossier or mixing FlowDoc metadata into Lexical document JSON.

**Restore and security calls:** v1 import is `new` only. Document, asset,
comment-thread, and reply ids rotate; block ids are preserved and references
are remapped. A restore therefore requires new `doc`-claim tokens and
bookmarks; `replace` is deferred to v1.1. Archives are plaintext ZIPs, so the
server's encryption at rest does not protect exported files. Archive export is
owner-gated and both transfer directions are audited.

**Trade-off:** v1 builds ZIPs in memory under explicit import/export resource
limits. History is opt-in because it dominates size; documents above the export
ceiling cannot be backed up until streaming export lands. The public archive
surface and its operator runbook were retired in the tree v1 reset;
database/asset backup guidance now lives in [Operations](operations.md).

## D21. Multi-instance: shared rooms with Redis fan-out, Postgres as the write authority

**Decision:** Run several FlowDoc instances with no affinity: any instance
may host any document, reconnects land anywhere, and the ingress sets no
cookie or routing table. The Hocuspocus Redis extension fans Yjs updates and
awareness out per document; Postgres advisory locks are the single authority
for snapshot stores, history appends, and agent writes; Redis is transport,
never the source of truth. Snapshot stores compare Yjs state vectors under
the document lock (skip stale, merge concurrent), history is deduplicated by
state hash and ordered by a per-document `version_seq`, and a Redis
heartbeat fence closes collaboration sockets with 1013 when the subscription
stops delivering. The extension's Redis Redlock is disabled
(`lockTimeout: 0`).

**Why:** Document affinity (ADR 0020) conflicts with "any instance,
reconnect anywhere" and pins hot documents to one instance. Redis fan-out
plus Postgres locks keeps the single-writer safety the persistence layer
already needed while removing routing state entirely. The first cutover was
stop-the-world (drain all v1, migration `0007`, start v2) because a mixed
v1/v2 window can regress document state and split rooms.

**Operations:** Readiness is split (`/api/ready` without Redis, `/ws/ready`
with the heartbeat fence); deploys drain (readiness 503 → 30 s window →
sockets close 1012); deletes and key rotations publish a
`document_lifecycle` Postgres notification that clears DEK caches and evicts
live rooms on every instance. Runbooks:
[`multi-instance-operations`](runbooks/multi-instance-operations.md),
[`disaster-recovery`](runbooks/disaster-recovery.md),
[`key-rotation`](runbooks/key-rotation.md). Failure injection, 500-client
load, and the security matrix are automated
(`scripts/chaos-multi-instance.mjs`, `scripts/load-collab.mjs`,
`scripts/security-multi-instance.mjs`; proof:
[`2026-12-06-multi-instance-proof.md`](superpowers/reviews/2026-12-06-multi-instance-proof.md)).

**Trade-off:** Redis becomes a correctness dependency for live
cross-instance collaboration (instances fail closed without it), a hot
document costs a copy of each update on every instance that has it open,
and hard crashes accept ≤5 s of history/content loss without a surviving
client. ADR 0020's affinity remains the documented fallback; approach C
(per-document owner lease) is a future seam at the
`storeDocumentRevision`/`DocumentLocks` interface, not a rewrite.

## Rejected options

- **Stable v1 collaboration path:** faster to ship, but block IDs and
  collaborative comments would need a later editor rewrite. Rejected after the
  product direction became agent-first.
- **Yjs 14 + `@lexical/y` now:** incompatible with Hocuspocus's Yjs 13
  transport. Rejected as a separate migration.
- **MCP writing directly to Postgres:** would bypass live CRDT state and the
  future auth boundary. Rejected.
- **Full Docker Compose for all local dev:** slower iteration, no hot reload.
  Rejected for the default dev path.
- **Comments UI in the MVP:** too much product surface for the first slice.
  Deferred.

## Verification evidence (2026-12-04)

- `npm run typecheck` — all four workspaces pass.
- `npm run build` — server `tsc`, React `tsup` + d.ts, MCP `tsup`, and Vite
  production build all pass. Vite only reports its standard >500 kB advisory.
- `npm test` — 2 server test files (seed + Markdown round-trip) and 2 React
  adapter tests pass.
- `npm run smoke:collab` — two clients sync a Yjs update, a fresh client reads
  the persisted value, and an unknown document is rejected.
- `npm run smoke:mcp` — 11 tools listed; create, insert, list, read, replace,
  delete by block id, and cleanup all pass over stdio.
- `npm run e2e` — Playwright with real Chrome: two users, bidirectional sync,
  presence (`Alice`, `Bob`), Markdown export, Markdown import, reload
  persistence, table insertion, table action bar (add row/column), table
  block-id exposure, floating selection toolbar, block-type and gutter insert
  menus, inline comment composer plus cancel/re-entry, comment
  create/reply/resolve, visible comment marks, active-thread highlighting,
  resolved-mark hiding, gutter comment count, gutter insert + drag
  handle, history list/preview, comments reloaded from the server, and
  side-by-side translation with an Arabic `dir="rtl"` pane all pass.
- `npm run smoke:history` — Alice creates, Bob edits, the version list shows
  Bob as the writer with a block-diff summary, preview returns Markdown, and
  restore appends a new version and reverts the exported Markdown.
- Comments API smoke test — create thread, list, reply, resolve, and delete
  against Postgres.
- Server restart test: imported Markdown, terminated the server, restarted it,
  and exported the same Markdown back from Postgres.
- `docker compose --profile full build server` — production server image builds.
- `docker compose config` — valid.

Screenshots: `docs/screenshots/editor-e2e.png` (full editor),
`docs/screenshots/side-by-side-translation.png` (English source with Arabic
translation), `docs/screenshots/block-gutter-comments.png` (hover controls +
open-comment badge), and `docs/screenshots/history.png` (version list,
attribution, preview).

## Open risks

1. Experimental Lexical APIs can change; exact versions are pinned and the
   public component interface is the insulation layer.
2. Single-process server; no horizontal scale or shared document lock.
3. Markdown round-trips are lossy for editor-only formatting.
4. No auth; do not expose publicly.
5. One initial block ID is deterministic across newly created documents. It is
   unique within each document, which is the API's contract, but it is not a
   global identifier.
6. Comments are not live-synced through Yjs. The panel polls or refetches on
   mutation, so a comment can be stale for up to the poll interval. A mark
   created just before a failed create call is removed on cancel; a tab that
   dies mid-create can leave an orphan mark.
7. History stores a full Yjs snapshot per coalesced version. Long-lived,
   frequently edited documents need retention or compaction.
8. The block gutter measures DOM rectangles. It handles editor, container, and
   window resizes, but an embedding host with an unusual scroll container may
   need to call a re-measure hook (not exposed yet).
