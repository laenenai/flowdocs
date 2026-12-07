# Document tree architecture: section-scoped documents, filtered trees, and tree moves

**Status:** Phase 0 spike complete; Phase 1 direction accepted
**Date:** 2026-12-07
**Related:** ADR 0001, ADR 0007, ADR 0008, ADR 0010, ADR 0012, ADR 0016,
ADR 0018, ADR 0019, ADR 0020, ADR 0021
**Decision in one line:** a document is a content-free tree; every section is
its own FlowDoc document; users receive only the section documents they may
read; hidden sections are omitted entirely — including their titles, IDs,
positions, counts, and existence.

## Spike outcome (2026-12-08)

The Phase 0 spike is complete; see
[the results and decision](../reviews/2026-12-07-document-tree-spike.md).

- One shared Hocuspocus WebSocket served two section providers, and both
  resynced on one new socket after reconnect.
- Filtered snapshots and events disclosed no hidden ID, title, position, or
  count. Hidden-node events became `tree.changed`; replay could send a filtered
  `tree.reset`.
- One tab-scoped SSE stream carried two documents, replayed from `Last-Event-ID`,
  and recovered a move missed while its host instance was down.
- Moves changed only tree metadata; node and content-document IDs stayed stable.
- The composite Lexical editor and the client's visibility mount/unmount path
  were not exercised; they remain Phase 1 work.

**Content transport decision:** separate top-level section documents over one
shared WebSocket per tab. Yjs subdocuments are rejected for Phase 1 because
per-subdocument ACL, history, comments, assets, and acceptance are not existing
first-class boundaries, and the shared-socket capability is proven.

## Intent

FlowDoc needs **section-level confidentiality** as a first-release
requirement:

- A user must not receive the content of a section they cannot read — not in
  the WebSocket document, not in REST responses, not in history, comments,
  checks, export, MCP output, errors, or logs.
- A user must not learn the **structure** of a section they cannot read:
  its title, ID, position, child count, progress, or existence.
- Sections must be able to nest.
- A user may edit one section and see another read-only. A section the user
  cannot read is absent, not masked.
- Locks remain a write gate: a user with edit permission still cannot edit a
  locked block; only an owner can unlock it.
- Section moves and nesting changes must reach every connected UI in real
  time, without shipping hidden content or structure.

The current model cannot satisfy the confidentiality requirement. A Hocuspocus
room is per document, and every connection receives the whole Y.Doc. Section
`read` is a policy hint, not a transport boundary. Filtering a shared Y.Doc per
connection would require a multi-view CRDT projection: a fragile design where
edits, state vectors, history, and comments all have to be reconciled.

This design chooses a different boundary: **the section is the unit of
collaboration, authorization, history, and comments.** A content-free tree
holds the structure; each section is a normal FlowDoc document.

## Goals

- Unauthorised section content is never transferred to a client.
- Unauthorised section structure is never disclosed: no titles, IDs,
  positions, counts, progress, or existence.
- Sections can nest to a bounded depth.
- A tree snapshot and section documents are independently authorized.
- Section moves, creates, deletes, renames, and ACL changes propagate in real
  time with deterministic ordering.
- Section moves do not move content between documents; only tree metadata
  changes.
- Locked blocks stay visible and readable; writes are denied until an owner
  unlocks.
- Existing blocks, comments, history, checks, templates, and export continue
  to work per section.
- The design can migrate existing flat documents and schema-2 templates.

## Non-goals

- Block-level confidentiality inside a visible section. Blocks inherit their
  section’s visibility.
- General workspace chat, channels, or DMs.
- Multi-region active-active writes.
- Collaborative structure editing by every editor. Structure changes are
  privileged.
- Cross-section block moves in the first slice.
- Rewriting the Yjs transport or replacing Hocuspocus.
- Sealing locked block content (ADR 0018) is a separate integrity decision.
  This design does not assume sealed blocks.

## Anti-goals

- Client-side masking. A blank block in a client that already received the
  content is not a security boundary.
- Blanking restricted blocks in a shared Y.Doc per connection.
- Masked placeholders that reveal that a hidden section exists or where it
  sits. A hidden section is removed, not greyed out.
- Deriving sections from H1/H2. Headings are content; sections are explicit
  structural nodes with stable IDs.
- One WebSocket per section.
- Leaking hidden node titles, IDs, counts, positions, or existence through
  snapshots, tree events, errors, metrics, or UI chrome.
- Showing gaps, counts, progress, or “restricted” labels that let a user infer
  omitted structure.
- Treating acceptance as a freeze without defining the reopen path.

## Constraints

- The host owns identity, role assignment, and token minting. FlowDoc verifies
  tokens and enforces policy.
- Postgres is the source of truth for tree structure, ACL, audit, and
  acceptance.
- Yjs/Hocuspocus remains the content transport.
- Redis remains the cross-instance fan-out for live rooms; the tree event
  stream must work across instances.
- The existing block, comment, history, requirements, translation, and export
  contracts should be reused per section, not duplicated.
- No new product dependency is required; SSE, `pg_notify`, and the existing
  Redis client cover the first slice.

## Approaches considered

### A. Single document plus extensions

Keep one Y.Doc per document. Add sealed blocks, owner-only unlock, a richer
outline, and server-side policy hints.

- **Pros:** no composition problem; one history, undo stack, find/replace, and
  acceptance digest; lowest migration cost.
- **Cons:** cannot hide section content from a client. Extending the model
  solves integrity and UX, not confidentiality.
- **Verdict:** rejected for the confidentiality requirement; retained as the
  path for lock integrity.

### B. Filtered projection of a shared Y.Doc

Keep one canonical document and derive a filtered Y.Doc per access scope.

- **Pros:** the editor still sees one document; omitted content can look
  seamless.
- **Cons:** bidirectional CRDT projection is the hard part. Client IDs, state
  vectors, structural changes, history, comments, and reconnect all diverge.
  A single missed filter leaks content or structure.
- **Verdict:** rejected for the first release; too fragile for a hard security
  promise.

### C. Content-free tree plus section documents (chosen)

The container holds only structure and metadata. Each section is a normal
FlowDoc document with its own Yjs room, history, comments, and ACL. The client
loads only the section documents it may read; everything else is omitted
entirely, with no placeholder, gap, or metadata.

- **Pros:** true isolation at the transport boundary; nesting is natural;
  section history/comments are independent; lazy loading; per-section
  revocation; node-scoped agents.
- **Cons:** editor composition, tree-level acceptance, cross-section
  operations, migration, more rooms and connections.
- **Verdict:** chosen, with a spike to prove composition and shared-socket
  behavior.

### D. Separate top-level documents per section

A variant of C where sections are ordinary documents linked by a manifest,
rather than subdocuments of a container.

- **Pros:** reuses the existing document API and room model most directly;
  easiest to implement incrementally.
- **Cons:** the tree is an external manifest; document-level acceptance and
  history need a coordinator; moving a section is a manifest update, not a
  document move.
- **Verdict:** the likely first implementation of C. Yjs subdocuments remain
  an alternative if Hocuspocus and Lexical support them cleanly.

## Architecture

### 1. Domain model

```text
DocumentTree (content-free)
├─ DocumentNode "finance"      → content document A
├─ DocumentNode "legal"        → content document B
│   ├─ DocumentNode "general"  → content document C
│   └─ DocumentNode "nda"      → content document D
└─ DocumentNode "appendix"     → content document E
```

- **DocumentTree** owns the root, node order, nesting, `tree_version`,
  workflow, and acceptance metadata. It holds no section content.
- **DocumentNode** is a section. It has a stable `node_id`, `parent_id`,
  `position`, `kind`, label, instructions, ACL, and a `content_document_id`.
- **Content document** is a normal FlowDoc document/Yjs room with blocks,
  history, comments, assets, and locks.
- **Hidden node** is omitted from the caller’s tree snapshot entirely. It has
  no placeholder, no label, no node ID, no position, and no content document.
  The client never learns that it exists.
- **Filtered tree** is the per-caller projection of visible nodes. Sibling
  positions are reindexed so gaps do not reveal omitted nodes.
- **Blocks inherit node visibility.** A user who can read a node can read all
  its blocks. A user who cannot read the node receives no block data.
- **Blocks may restrict `edit`, `comment`, and `review` inside a visible
  node.** A block grant is an intersection with the node grant: it can remove a
  capability, never add one the node did not grant. A block cannot restrict
  `read`; content is already delivered with the node document. A block that
  must be unreadable becomes a child node instead.
- **Node labels are metadata.** They are not editable content blocks. H1/H2
  are ordinary heading blocks inside a node and never create or change ACL.

### 2. Visibility and authorization

Effective access is **parent access ∩ node grant**:

- A user must be able to read the parent to see a child.
- A child may restrict access further (Finance visible, Legal restricted).
- A child may not grant access above its parent. If a child names a role that
  has no read access to any ancestor, template validation rejects it as
  unreachable.
- The document owner has full visibility and all capabilities, including
  `unlock`. If an owner cannot see a node, they cannot administer it, so owner
  bypass is deliberate.
- A hidden node is a **whole hidden subtree**. Because visibility is inherited,
  there are no visible descendants under a hidden parent. The subtree is
  removed as a unit; no placeholder and no trace are emitted.

Capabilities per node:

| Capability | Meaning |
| --- | --- |
| `read` | Receive the node and its blocks. |
| `comment` | Read and write comments; implies `read`. |
| `edit` | Write blocks when unlocked; implies `read` and `comment`. |
| `review` | Approve/request changes and mark blockers; implies `read`. |
| `unlock` | Owner-only; release a block lock. |
| `manage_tree` | Create, move, rename, delete, and re-parent nodes. Owner-only in v1. |

Template validation rejects `comment`, `edit`, or `review` without `read`.
`edit` without `comment` is allowed only if comments are intentionally disabled
for that role; otherwise the normal implication applies.

Block-level grants are narrower than node grants. A block ACL entry such as
`finance-reviewer: [view]` on an otherwise editable node removes `edit` and
`comment` for that role on that block. It cannot grant access the node does not
already provide. This is what lets a Finance reviewer edit the budget table
while a Legal reader sees it read-only, without making every block a separate
document. True block-level unreadability is a node boundary, not a block flag.
The lock remains a separate gate: even with block `edit`, a locked block returns
`BlockLocked` until the owner unlocks it.

#### What “no structure leak” means

A filtered tree must be indistinguishable from a document that never had the
hidden nodes:

- Hidden nodes are absent from snapshots, events, counts, progress, and UI
  chrome. There is no “restricted section” placeholder and no gap where a
  node was removed.
- Sibling positions are reindexed for the caller. If visible nodes A and C were
  siblings with hidden B between them, the caller sees A at position 0 and C at
  position 1, not A at 0 and C at 2.
- `hasChildren` describes visible children only. A visible parent with hidden
  children does not advertise them.
- Block counts, required totals, progress, and comment counts are computed over
  the visible tree only for display. Acceptance still uses the full server-side
  tree.
- A visible node always has visible ancestors. A child cannot be visible under
  a hidden parent; template validation rejects unreachable grants.
- Specific events are sent only for nodes the recipient can see. Any change
  involving hidden structure produces a generic `tree.changed` carrying only
  the new version.
- Acceptance, requirement, comment, and error messages never name a hidden
  node or explain that content was removed. A non-owner sees a generic “not
  ready” reason; the owner sees the full reason.
- The UI does not show a “filtered view” banner. That banner would itself
  disclose that hidden content exists. If access requests are needed, they are
  a separate workflow outside the document view.

### 3. Source of truth and transport

| Concern | Store / transport |
| --- | --- |
| Tree structure, order, nesting | Postgres (`document_trees`, `document_nodes`) |
| Node ACL | Postgres, derived from template roles + host token claims |
| Tree changes in real time | One authenticated SSE stream per tab, multiplexed by document, global `event_seq` |
| Section content | Yjs/Hocuspocus per content document |
| Section history/comments | Postgres per content document |
| Acceptance snapshot | Postgres, referencing `tree_version` + node revisions |
| Cross-instance fan-out | Redis for content rooms; Postgres tree-event log + `pg_notify` wake-up for SSE |

#### Connection topology

Tree events do **not** travel over the Hocuspocus WebSocket in v1. Hocuspocus
is a WebSocket transport for Yjs content; SSE is a separate HTTP stream.

```text
Browser tab
├─ Hocuspocus WebSocket  ── section content rooms (one shared socket)
└─ Document event SSE    ── one stream for every open document in the tab:
                            tree moves, visibility changes, comment events,
                            requirement invalidation
```

- One shared Hocuspocus WebSocket serves every visible section provider.
- **One authenticated SSE stream per tab**, not per document. It multiplexes
  the tab's open documents and can also carry comment events from ADR 0008.
- The stream is opened with the current document set:

  ```http
  GET /api/events?documents=doc-1,doc-2
  Last-Event-ID: <global event_seq>
  ```

- A document open/close reconnects with a new `documents=` list. `Last-Event-ID`
  replays the gap. The client debounces the reconnect.
- Each SSE event carries its document identity, so the tab routes it to the
  right tree/editor:

  ```json
  {"documentId":"doc-2","treeVersion":43,"event":{"type":"tree.node.moved","nodeId":"node-legal","position":2}}
  ```

- A move command is a REST `POST`; the resulting event arrives on the SSE
  stream. The client does not need a second WebSocket for structure.

Why not multiplex tree events over Hocuspocus:

- Hocuspocus stateless messages are scoped to a document room. A control room
  shared by all users cannot be filtered per user, so it would leak hidden node
  metadata; a per-user room would reintroduce a second connection and a second
  authorization path.
- Attaching tree events to a content room couples structure to the lifecycle of
  one section. Closing or reconnecting that section would drop tree events.
- SSE has a natural replay/resume model (`Last-Event-ID`) and keeps
  server-authoritative events separate from CRDT content.
- A single-connection design is possible later through a document event
  multiplexer, but it is not worth coupling the two transports in the first
  slice.

The cost is two connections per tab. That is acceptable for an editor: HTTP/2
multiplexes them, the SSE stream is idle most of the time, and a background tab
can pause it and resync from the tree snapshots on resume.

#### Event bus interface

The durable source of truth is the `document_tree_events` table. The bus is
only a wake-up, so the transport can change without changing delivery
semantics:

```ts
export type TreeNotification = {
  documentId: string;
  eventSeq: number;
  treeVersion: number;
};

export interface TreeEventBus {
  start(): Promise<void>;
  stop(): Promise<void>;
  publish(notification: TreeNotification): Promise<void>;
  subscribe(handler: (notification: TreeNotification) => void): () => void;
}
```

- **PostgresTreeEventBus** is the default: `pg_notify` on publish and one
  dedicated `LISTEN` connection per instance.
- **MemoryTreeEventBus** is the unit-test adapter.
- **NATS** can implement the same interface by publishing to a
  `flowdoc.tree.*` subject and subscribing to the wildcard. Core NATS is
  at-most-once, so the Postgres event table still owns replay. A JetStream
  implementation may be added later, but it must not become a second source of
  truth.
- The writer publishes after the move transaction commits. If the publish is
  lost, the hub's catch-up reads the committed event row. The bus is never
  allowed to make a committed move invisible.

#### Multi-instance SSE fan-out

An SSE connection is pinned to one API instance. A move can be committed on any
instance, so every instance needs a way to deliver it to its local streams.

1. The move transaction inserts a `document_tree_events` row (global
   `event_seq` plus per-document `tree_version`) and commits.
2. The writer calls `TreeEventBus.publish({documentId, eventSeq, treeVersion})`.
   The Postgres implementation uses `pg_notify`; NATS would publish to its
   subject. The payload is ids and versions only — never a node title or
   content.
3. Every instance keeps one bus subscription. On a notification, the local
   `TreeEventHub` finds subscribers for that document and reads event rows
   newer than each subscriber's cursor.
4. The hub also runs a periodic catch-up (for example every 5 seconds) for
   documents with local subscribers. It compares the subscriber cursor with
   the newest `document_tree_events.event_seq` and reads any missing rows. This
   covers a missed publish, a bus reconnect, or a short database blip.
5. A client that reconnects sends `Last-Event-ID` (its global `event_seq`). The
   hub replays rows after that cursor for the current document set, filtered
   for that client, then attaches the live stream. If the cursor is older than
   the retention window, or the client's visibility changed, the hub sends
   `tree.reset` with fresh filtered snapshots instead of replaying.
6. To avoid a replay/live race, the hub registers the subscriber and buffers
   new notifications before reading the backlog, or reads a watermark and
   replays up to it before attaching. It never drops an event between the
   snapshot and the live stream.
7. Replay uses the caller's **current** visibility. If a node became hidden
   since the client's cursor, the hub sends `tree.reset` rather than replaying
   an event that names it.

Delivery filtering and ordering:

- `event_seq` is the SSE event ID and the single stream cursor. `tree_version`
  remains the per-document snapshot version; a per-document gap triggers a
  `GET /tree` refetch.
- The hub filters each event against the subscriber's current visibility. A
  node-specific event for a hidden node becomes `tree.changed`; a hidden node's
  ID, label, or position is never placed on the wire.
- Events are delivered in `event_seq` order. A slow client is disconnected
  rather than buffered without bound; it resumes from `Last-Event-ID`.

#### Why there is no advisory lease

There is no “notifier leader” per document, and none is needed:

- The `document_trees` row lock serializes writers. One transaction commits one
  `tree_version` and one event row; there is no second writer to elect.
- The event table is authoritative. A notification is a wake-up, not the event;
  every instance reads the table for ordering and replay.
- Catch-up repairs a missed wake-up, a bus reconnect, or a short database blip.
  A lease would not close that window; it would only add leader election,
  renewal, and failover delay.
- SSE delivery is at-least-once. Clients dedupe by `event_seq`, so a duplicate
  wake-up is harmless.
- If NATS or Redis is used, the writer publishes once after commit. A crash
  before publish is repaired by catch-up. A lease would not make the publish
  transactional.
- An advisory lock or `FOR UPDATE SKIP LOCKED` is appropriate for a dedicated
  outbox worker only when the notification has external side effects that must
  not run twice — email, push, webhooks. Tree SSE wake-ups do not.

Failure behaviour:

- **Instance crash or drain:** the SSE stream closes; the client reconnects to
  another instance and resumes from `Last-Event-ID`. The drain sequence should
  close SSE streams with a retry hint.
- **Missed bus publish:** periodic catch-up reads the missing rows. A client
  never depends on a wake-up surviving.
- **Postgres unavailable:** readiness fails; the stream closes or stops
  delivering. The client reconnects and replays when Postgres recovers. Serving
  stale tree events is not allowed.
- **Redis unavailable:** tree SSE still works; content collaboration is fenced
  as it is today.
- **NATS unavailable:** the Postgres adapter remains the default; if a
  deployment switches to NATS, catch-up still repairs the gap.

Ingress and lifecycle:

- SSE responses must disable buffering (`Cache-Control: no-cache,
  no-transform`, `X-Accel-Buffering: no`) and send a heartbeat comment every
  15–30 seconds.
- The ingress read timeout must exceed the heartbeat interval, and HTTP/2
  multiplexing should be enabled.
- Cap SSE connections per instance and per user. One stream per open tab is the
  target.
- A token that expires closes the stream; the client refreshes the token and
  reconnects with `Last-Event-ID`. This is the same host-driven refresh contract
  as the collaboration token.

**The tree is not a Yjs document.** It is server-authoritative because:

- structure edits need validation (cycles, depth, ACL inheritance, template
  constraints) and an audit trail;
- a shared Yjs tree would leak hidden node titles and structure;
- per-user filtering of a Yjs tree reintroduces the projection problem;
- tree edits are infrequent and can be online-only, while content editing
  remains real-time.

If structure editing later becomes high-frequency and collaborative, a Yjs
container can be reconsidered. It is not the first slice.

### 4. Section move propagation

A section move is a **metadata operation**. The node ID and content document ID
do not change, so the moved section’s editor does not reload and no content is
copied.

#### Command

```http
POST /api/documents/:documentId/tree/move
If-Match: "tree-42"
Content-Type: application/json

{
  "nodeId": "node-legal",
  "parentId": "node-root",
  "position": 2
}
```

The server validates:

- caller has `manage_tree` (owner in v1);
- node and parent exist and belong to this tree;
- the move does not create a cycle;
- depth and node-count limits are respected;
- the target parent is not the node itself or its descendant;
- the node is not template-fixed, if the template marks structure as fixed;
- the caller can read the target parent and the moved subtree.

#### Transaction

All tree mutations serialize on one `document_trees` row:

1. `SELECT ... FOR UPDATE` the tree row.
2. Validate the move against the current tree.
3. Update `parent_id` and `position`; reindex sibling positions.
4. Increment `tree_version`.
5. Append a `document_tree_events` row.
6. Commit, then publish the event.

Positions are integers with a reindex inside the transaction. Trees are small;
fractional indexing is a later optimization if move volume grows.

The response is the new `tree_version` and the moved node:

```json
{
  "treeVersion": 43,
  "node": {
    "id": "node-legal",
    "parentId": "node-root",
    "position": 2
  }
}
```

#### Events

Events are small, versioned, and contain no hidden content. They are delivered
over an authenticated document event stream (SSE for v1). `parentId` and
`position` are projected through the recipient's filtered snapshot, never
copied from the raw tree row: a move beside a hidden sibling arrives at the
recipient's visible position, and a hidden parent ID is never sent.

```json
{"type":"tree.node.moved","treeVersion":43,"nodeId":"node-legal","parentId":"node-root","position":2,"at":"2026-12-07T12:34:56.000Z"}
```

Other events:

```json
{"type":"tree.node.created","treeVersion":44,"node":{...}}
{"type":"tree.node.renamed","treeVersion":45,"nodeId":"node-legal","label":"Legal review"}
{"type":"tree.node.deleted","treeVersion":46,"nodeId":"node-legal"}
{"type":"tree.node.visibility","treeVersion":47,"nodeId":"node-legal","visible":false}
{"type":"tree.changed","treeVersion":48}
```

`tree.changed` is the safe fallback: it carries only the new version. It is
sent when the change involves a node the recipient cannot see, or when
filtering the event would reveal hidden structure.

#### Client application

1. The owner drags a section. The UI applies an optimistic reorder and marks
   the tree as pending.
2. The client sends the move with `If-Match: "tree-N"`.
3. On success, the client waits for the matching event or accepts the response
   as confirmation.
4. On `409` (stale version), the client refetches the tree snapshot and
   discards the optimistic move.
5. On a version gap (`event.treeVersion > current + 1`), the client refetches
   the snapshot instead of guessing.
6. If the moved node is visible and remains visible, the container reorders it
   in place. The section editor stays mounted; no content reload.
7. If the move changes visibility, the server sends `tree.node.visibility`.
   The client mounts or destroys that node’s provider and evicts its local
   document state.
8. If the move affects a hidden subtree, the user receives `tree.changed` and
   refetches the filtered tree. No hidden node ID, title, position, count, or
   existence is sent. Visible sibling positions are reindexed so the refetched
   tree has no gap.
9. If acceptance existed, the tree version change invalidates it; the
   requirements panel refreshes and derives `reopened`.

#### What a move does not do

- It does not move blocks between content documents.
- It does not change any node’s `content_document_id`.
- It does not reconnect editors for a purely positional move.
- It does not let an editor move a section into a parent they cannot read.

#### Cross-section block moves

Moving a block from one section to another is a **content** operation across two
Yjs documents, not a tree move. It needs a server-side command that removes the
block from one document, inserts it into another with a new block ID, remaps
comments/anchors, and audits the result. It is deferred; the first slice
disables drag/drop across section boundaries. Copy/paste can still create a new
block in the destination section.

### 5. Tree snapshots and structure filtering

```http
GET /api/documents/:documentId/tree
```

Response for a caller who can read Agreement and Appendix but not Legal:

```json
{
  "treeVersion": 42,
  "root": "node-root",
  "nodes": [
    {
      "id": "node-root",
      "parentId": null,
      "position": 0,
      "kind": "section",
      "label": "Agreement",
      "contentDocumentId": "doc-root"
    },
    {
      "id": "node-appendix",
      "parentId": "node-root",
      "position": 1,
      "kind": "section",
      "label": "Appendix",
      "contentDocumentId": "doc-appendix"
    }
  ]
}
```

Rules:

- Hidden nodes are absent. There is no `masked` flag, no placeholder, no
  `contentDocumentId`, no label, no ID, and no block data.
- Positions are reindexed among visible siblings. In the example, Legal would
  have been position 1 and Appendix position 2 in the full tree; the caller sees
  Agreement at 0 and Appendix at 1, with no gap.
- `hasChildren` and any child count are computed from visible children only. A
  visible parent does not advertise hidden children.
- Progress, required totals, comment counts, and check summaries are computed
  over the visible tree for display. Acceptance still uses the full server-side
  tree.
- A visible node always has visible ancestors. If the root is not readable, the
  caller sees an empty tree or `404`, never an orphaned child.
- The snapshot never contains a hidden node ID, including in `parentId`,
  diagnostics, or an access-denied explanation. There is no “some sections are
  restricted” banner inside the document; that banner would itself disclose
  hidden structure. Access requests, if needed, are a separate workflow outside
  the document view.
- The snapshot has an `ETag`/`treeVersion`. A conditional request that is
  current returns `304`.

### 6. Editor composition

- The container renders the filtered tree and one section editor per visible
  node. Hidden nodes are absent, not greyed out and not replaced by a
  placeholder.
- Only visible/expanded nodes open a content provider. Folded nodes do not load
  content.
- Section editors share one logical document view but keep per-section undo
  stacks.
- Selection and cursors cannot reach a hidden node because it is not in the
  client tree. Visible sections are laid out contiguously; no gaps reveal that
  something was removed.
- Find/replace is per visible section in v1; cross-section replace is a
  server-side operation later.
- Copy/paste across sections is allowed for rich text; block IDs are remapped
  on paste.
- Drag/drop of a block across a section boundary is disabled in v1.
- The outline is the filtered tree. Heading blocks may appear as optional
  sub-entries, but they are never ACL boundaries. The outline has no hidden
  entries, counts, or progress.

### 7. History and acceptance

- Each content document keeps its existing `document_versions` history.
- Tree changes append to `document_tree_events` and increment
  `tree_version`.
- A document-level acceptance snapshot records:
  - `tree_version`,
  - `{node_id, content_revision}` for every node,
  - the manifest and policy digests.
- Any content edit or tree mutation after acceptance invalidates the snapshot.
  A section move is a structural change and therefore invalidates acceptance.
- Acceptance is written in one Postgres transaction that locks the tree row and
  reads committed node revisions. Content edits that commit after the snapshot
  are detected as post-accept changes; no distributed transaction is required.
- A hidden node can still block acceptance. A non-owner sees a generic
  “Requirements are not met” reason with no reference to a hidden section, its
  content, checks, or labels. The owner sees the full reason. The generic
  message must not imply that hidden content exists; it is the same message a
  visible failing check would produce.
- Per-node restore is supported first. Tree-level restore is a later design.

### 8. Comments, checks, and requirements

- Comments and checks are node-scoped: `(node_id, thread_id, block_id)`.
- Hidden node comments/checks are not returned.
- Requirements projection aggregates visible nodes; the server computes the
  full acceptance result but filters the explanation for the caller.
- A blocking comment or failing check in a hidden node can block acceptance;
  the caller-facing reason is generic and never names or counts a hidden node.
  It is indistinguishable from an ordinary visible failure.
- Block IDs remain unique within a content document, not globally. Every
  reference is `(node_id, block_id)`.

### 9. Templates

Schema 3 adds recursive sections:

```yaml
sections:
  - key: finance
    label: {en: Finance}
    acl:
      finance-reviewer: [edit, review]
    blocks: [...]
    sections:
      - key: budget
        label: {en: Budget}
        acl:
          finance-reviewer: [edit]
        blocks: [...]
```

- Each template section becomes a `DocumentNode`; each node gets its own
  content document at instantiation.
- Child ACL roles must be reachable from an ancestor; publish-time validation
  rejects unreachable grants.
- `lockOverrideRoles` is removed in favor of the owner-only unlock rule.
  Owner-only is a deliberate v1 constraint; a later block-owner model can
  reintroduce delegated unlock.
- Template sections can be marked `fixed` (cannot be moved/deleted) or
  `movable` (owner can restructure). The default should be fixed for
  template-defined sections; author-added sections are movable.
- Schema 2 maps to a one-level tree: every existing section becomes a node;
  schema-1 documents map to a single root node containing all blocks.

### 10. API and MCP

Tree API:

```text
GET    /api/documents/:id/tree
GET    /api/events?documents=:id,:id         (SSE, one stream per tab)
POST   /api/documents/:id/tree/nodes
POST   /api/documents/:id/tree/move
PATCH  /api/documents/:id/tree/nodes/:nodeId
DELETE /api/documents/:id/tree/nodes/:nodeId
```

Node-scoped content routes either embed the node:

```text
GET  /api/documents/:id/nodes/:nodeId/blocks
POST /api/documents/:id/nodes/:nodeId/blocks
```

or use the content document ID returned by the tree snapshot. The embedded form
is preferred: it makes the tree authorization check unavoidable.

MCP additions:

```text
get_document_tree
get_section
create_section
move_section
rename_section
delete_section
read_section_blocks
replace_section_block
```

Every tool resolves the node and enforces `read`/`edit`/`manage_tree` before
touching content.

### 11. Tokens

The host continues to mint the token. The token needs node-scoped grants:

```json
{
  "doc": "tree-document-id",
  "nodeRoles": {
    "node-finance": ["finance-reviewer"],
    "node-legal": ["legal-viewer"]
  }
}
```

Bounds must be explicit: maximum nodes per token, maximum roles per node, and a
maximum serialized claim size. If the tree is too large for a token, the host
must use a session/grant lookup or a compact grant reference; that is an open
design risk.

A content room authenticates with the same tree token and checks the node grant
before admitting the connection. A tree ACL change requires a new token and
must close affected node providers.

### 12. Security and revocation

- Every read path filters by node: WebSocket, REST, SSE, history, comments,
  checks, export, MCP, translation, errors, and logs.
- The server never sends hidden block content, hidden node labels, IDs,
  positions, counts, progress, existence, hidden history, or hidden comment
  bodies.
- On ACL change, the server:
  1. recomputes effective access;
  2. appends a tree event;
  3. closes live connections for nodes that became hidden;
  4. evicts local document state and caches for those nodes.
- A revoked user must not retain a live Y.Doc for a hidden node. This is the
  section-level equivalent of the current document-move connection close.
- Structure edits are audited with actor, reason, before/after parent and
  position.
- Hidden content or structure must not appear in error messages, request IDs,
  metrics labels, or logs.

### 13. Operations

- A document with N visible sections and U users can create N×U content rooms.
  Lazy loading and folding are required, not optional.
- A shared multiplexed WebSocket is required; one socket per section is a
  non-goal. The spike must prove Hocuspocus can host multiple document names
  over one connection, or that Yjs subdocuments work with the Lexical
  collaboration plugin.
- Tree events are low-volume: Postgres event log plus `pg_notify` wake-up;
  content fan-out stays on Redis.
- Metrics: open SSE streams, tree event lag, replay count, catch-up count,
  slow-client disconnects, move latency, visible-node counts, provider
  mount/unmount counts, and ACL-triggered closes. Never use hidden node IDs or
  labels as metric labels.
- Backups must include `document_trees`, `document_nodes`,
  `document_tree_events`, content documents, history, comments, and assets.
- Drain closes every node room; readiness continues to gate new rooms.

### 14. Migration

1. Add tree tables and backfill every existing document with a single root
   node containing all current blocks. The content document ID is unchanged.
2. Map schema-2 templates to a one-level schema-3 tree. Keep the old manifest
   readable for pinned documents.
3. Run dual-read compatibility for old block routes against the root node.
4. Put new sectioned documents behind a feature flag.
5. Migrate existing documents lazily on first open, with a batch backfill for
   reporting and backup completeness.
6. Keep a rollback path: the content documents remain valid FlowDoc documents
   even if the tree metadata is ignored.

## Verification

- **Leak matrix:** for a user with partial access, assert zero hidden content in
  WebSocket frames, REST responses, SSE events, history, comments, checks,
  export, MCP output, errors, and logs.
- **Structure leak:** snapshots, SSE payloads, error messages, metrics, and logs
  contain no hidden node IDs, titles, positions, counts, progress, or existence.
  Visible sibling positions are contiguous. A hidden-node move produces only
  `tree.changed`.
- **Move propagation:** one client, two clients, and two instances; optimistic
  move, stale version, version gap, hidden sibling, visibility change, and
  section deleted while open.
- **One SSE stream per tab:** two open documents share one SSE connection;
  `Last-Event-ID` is the global `event_seq`; a document open/close reconnects
  with the new document set and replays the gap.
- **Multi-instance SSE:** a move committed on instance A reaches an SSE stream
  on instance B; instance crash/reconnect replays from `Last-Event-ID`; a missed
  bus publish is repaired by catch-up; Redis down still delivers tree events;
  Postgres down fails closed.
- **Composition:** cursor/selection around an omitted node, undo per section,
  copy/paste across sections, find/replace in a visible section.
- **Acceptance:** content edit invalidates; tree move invalidates; hidden
  blocking check gives a generic reason; restore per node.
- **Revocation:** removing access closes the node provider and evicts state.
- **Load:** many visible nodes, many users, shared socket, tree event fan-out,
  many SSE streams.
- **Migration:** flat document becomes a one-node tree; schema-2 template
  becomes a one-level tree; pinned documents still render.

## Phases

1. **Spike and ADR.** Prove shared-socket composition (or Yjs subdocs),
   filtered trees with no structure leak, per-node auth, leak matrix, versioned
   move events, and multi-instance SSE replay.
2. **Flat tree.** Tree manifest, one level of section documents, filtered tree
   snapshots, node ACL, tree snapshot, move events, owner-only structure edits,
   and per-node content.
3. **Nested tree.** Child sections, inheritance validation, tree-level
   acceptance, aggregate requirements, and revocation.
4. **Cross-section operations.** Block move between sections, cross-section
   find/replace, partial export, and tree-level history/restore.
5. **Migration and rollout.** Backfill, compatibility window, feature flag,
   and removal of the old single-document section path.

## Open decisions

1. **Filtered-view disclosure:** should the UI tell a user that the tree is
   incomplete? Strict no-structure-leak says no, because even a neutral
   “filtered view” banner discloses that hidden content exists. The
   recommendation is no in-document disclosure; access requests are a separate
   workflow outside the document view.
2. **Structure authority:** owner-only in v1, or a `manage_tree` capability
   that templates can grant?
3. **Template-fixed sections:** are template-defined sections immutable in
   position, or can an owner move them?
4. **Event bus:** Postgres `LISTEN/NOTIFY` default, with NATS as an optional
   `TreeEventBus` implementation. NATS core is a wake-up only; the Postgres
   event table remains the replay source. Should NATS be a production
   dependency now, or is the default enough for the first release?
5. **Content transport — decided (2026-12-08):** separate top-level section
   documents over one shared WebSocket per tab. The provider spike opened one
   socket for two providers and proved document isolation and reconnect; the
   Phase 1 editor wrapper must attach providers explicitly and connect after
   attach. Yjs subdocuments would not inherit per-section ACL, history,
   comments, assets, or acceptance.
6. **Cross-section block moves:** disabled in v1, or a server-side move command
   with block-ID remapping?
7. **Acceptance:** does a pure section move invalidate acceptance immediately,
   or only when content changes? The recommendation is immediate, because the
   structure is part of the accepted artifact.
8. **Token size:** node roles in the token, or a host-side grant lookup for
   large trees?
9. **Document-level undo and find/replace:** per section only in v1, or a
   composite UX from the start?
10. **Lock integrity:** are locked blocks still soft, or does this design ship
    alongside sealed blocks (ADR 0018)?
11. **Block-level grants:** do blocks get their own `acl` entries for
    `edit`/`comment`/`review`, or is every capability node-scoped except the
    lock? The recommendation is block-level restriction (intersection), because
    it matches the “Finance edits the budget, Legal reads it” use case without
    creating a node per block. A block that needs its own visibility becomes a
    child node.
