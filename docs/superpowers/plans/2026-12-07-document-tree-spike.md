# Document tree spike — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> `superpowers:executing-plans` to implement this plan task-by-task. Steps use
> checkbox (`- [ ]`) syntax for tracking. Commit after each task.

**Goal:** Prove the four assumptions that decide whether the document-tree
architecture is viable: a filtered tree leaks no structure, section moves
propagate to clients, a shared WebSocket can host multiple section providers,
and multi-instance SSE replays correctly.

**Architecture:** A content-free `document_trees`/`document_nodes` control
plane in Postgres, a filtered tree snapshot per caller, versioned
`document_tree_events` with a global `event_seq`, a `TreeEventBus` wake-up
(Postgres default, memory test adapter, NATS seam), and one SSE hub per
instance serving one stream per tab. The spike uses one level of section nodes.
Content documents are ordinary FlowDoc documents; the spike does not wire the
Lexical composite editor yet.

**Tech Stack:** TypeScript, Express 5, Postgres (`pg`), Hocuspocus 4.9, Yjs 13,
Vitest, React 19, existing dev auth.

**Spec:** `docs/superpowers/specs/2026-12-07-document-tree-architecture-design.md`

## Global constraints

- No new product dependency. Use `pg`, `express`, `@hocuspocus/provider`, and
  the existing test harness.
- This is a **spike**, not the production migration. It adds new tables and
  routes; it does not migrate existing documents or remove `document_sections`.
- Hidden nodes are omitted, never masked. A hidden node's ID, title, position,
  count, progress, and existence must not appear in any response or event.
- Effective visibility is `parent access ∩ node grant`; the owner bypasses both.
- Tree moves are owner-only in this spike. `manage_tree` is not granted by
  templates yet.
- The move transaction inserts the event row and commits; the `TreeEventBus`
  publishes afterwards. A missed publish is repaired by catch-up from the
  event table. The Postgres bus uses `pg_notify`; NATS is an optional adapter
  seam and is not added as a dependency in this spike.
- One SSE stream per tab multiplexes the open documents. `Last-Event-ID` is the
  global `document_tree_events.event_seq`; `tree_version` remains per document.
- SSE uses Postgres `document_tree_events` as the durable log; the bus is only
  a wake-up. No Redis dependency for tree events.
- Server tests that need Postgres are gated by `TEST_DATABASE_URL`, following
  the existing integration-test pattern.
- Every task ends with the relevant tests passing and a commit.

## Review focus

- A hidden node must not leak through `parentId`, positions, `hasChildren`,
  counts, progress, SSE payloads, errors, or logs.
- A missed bus publish must be repaired by catch-up; a replay/live race must
  not drop an event.
- Concurrent moves must not lose updates; a stale `If-Match` returns `409`.
- Moving a section must not move content or reconnect its editor when
  visibility is unchanged.
- Shared-socket proof must count sockets, not just assert two providers work.

---

### Task 1: Tree schema and filtered snapshot

**Files:**
- Create: `migrations/0013_document_tree.sql`
- Create: `migrations/0013_document_tree.down.sql`
- Create: `packages/server/src/tree/types.ts`
- Create: `packages/server/src/tree/visibility.ts`
- Create: `packages/server/src/tree/visibility.test.ts`
- Create: `packages/server/src/tree/tree-db.ts`
- Create: `packages/server/src/tree/tree-db.integration.test.ts`

**Interfaces:**
- `TreeCapability = 'read' | 'comment' | 'edit' | 'review' | 'manage_tree'`
- `NodeAcl = Record<string, TreeCapability[]>`
- `TreeNodeRow = { id, documentId, parentId, position, kind: 'section',
  label, contentDocumentId, acl }`
- `VisibleTreeNode = { id, parentId, position, kind, label,
  contentDocumentId }`
- `TreeSnapshot = { documentId, treeVersion, rootId, nodes: VisibleTreeNode[] }`
- `resolveNodeCapabilities({claims, nodeAcl, parentCapabilities})` returns a
  `Set<TreeCapability>`; owner returns every capability.
- `filterTree({documentId, treeVersion, rows, canRead})` returns a
  `TreeSnapshot` with hidden nodes removed and positions reindexed per visible
  parent.
- `loadTreeRows(documentId)`, `loadTreeVersion(documentId)`,
  `createTree({documentId, root})`, `insertNode(node)`.

- [ ] Write failing visibility tests:
  - owner sees every node;
  - a child role cannot see a node the parent does not grant;
  - a hidden subtree is absent even when a descendant names the role;
  - visible sibling positions are contiguous after hidden nodes are removed;
  - `hasChildren`/counts are visible-only (the snapshot has no hidden child).
- [ ] Add the migration with:
  - `document_trees(document_id PK, tree_version bigint default 1, timestamps)`;
  - `document_nodes(id PK, document_id FK, parent_id FK, position, kind,
    label, content_document_id FK, acl jsonb, timestamps)`;
  - one root per document via a partial unique index on `document_id WHERE
    parent_id IS NULL`;
  - unique visible sibling positions via `(document_id, parent_id, position)
    WHERE parent_id IS NOT NULL`;
  - `document_tree_events(id PK, document_id FK, tree_version, type, node_id,
    payload jsonb, actor_id, actor_name, created_at, UNIQUE(document_id,
    tree_version))`;
  - indexes on `(document_id, parent_id, position)` and
    `(document_id, tree_version)`.
- [ ] Implement the projection and DB helpers.
- [ ] Write the Postgres integration test: seed a root, visible child, hidden
  child, hidden grandchild; assert the filtered snapshot has no hidden IDs,
  labels, or positions and contiguous visible positions.
- [ ] Run `TEST_DATABASE_URL=... npm test -w @lexical-collab/server -- tree`.
- [ ] Commit.

### Task 2: Move command, event log, and event bus

**Files:**
- Create: `migrations/0014_document_tree_event_seq.sql`
- Create: `migrations/0014_document_tree_event_seq.down.sql`
- Create: `packages/server/src/tree/move.ts`
- Create: `packages/server/src/tree/move.integration.test.ts`
- Create: `packages/server/src/tree/events.ts`
- Create: `packages/server/src/tree/events.test.ts`
- Create: `packages/server/src/tree/event-bus.ts`
- Create: `packages/server/src/tree/event-bus.test.ts`
- Modify: `packages/server/src/tree/tree-db.ts`

**Interfaces:**
- `TreeNotification = {documentId, eventSeq, treeVersion}`
- `TreeEventBus = {start, stop, publish, subscribe}`
- `MemoryTreeEventBus` for tests; `PostgresTreeEventBus` default
  (`pg_notify` + one dedicated `LISTEN`); NATS is an adapter seam.
- `MoveNodeInput = {documentId, nodeId, parentId, position, baseVersion,
  actor, claims, bus}`
- `MoveNodeResult = {treeVersion, node: VisibleTreeNode, event?: TreeEvent,
  eventSeq?: number}`
- Errors: `TreeVersionConflict` (409), `TreeCycle` (422), `TreeDepth` (422),
  `TreeNotFound` (404), `TreeForbidden` (403).
- `TreeEvent = {type, treeVersion, nodeId?, parentId?, position?, at}`
- `filterTreeEvent(event, visibleNodeIds)` returns `tree.changed` for any
  event naming a node outside the visible set.

- [ ] Add `event_seq bigint GENERATED ALWAYS AS IDENTITY` to
  `document_tree_events`, with a unique index.
- [ ] Write failing event tests: a visible `node.moved` passes through; a
  hidden node's moved event becomes `tree.changed`; hidden IDs never appear in
  the serialized payload.
- [ ] Write failing bus tests: memory publish/subscribe/unsubscribe, malformed
  notification rejection.
- [ ] Write failing move tests:
  - owner moves a node, increments `tree_version` once, and gets an
    `eventSeq`;
  - the bus receives `{documentId, eventSeq, treeVersion}`;
  - a stale `baseVersion` returns `TreeVersionConflict`;
  - moving a node under its own descendant returns `TreeCycle`;
  - a non-owner returns `TreeForbidden`;
  - a no-op move writes no event and publishes nothing.
- [ ] Implement `moveNode`:
  - `BEGIN`; `SELECT tree_version FROM document_trees WHERE document_id = $1
    FOR UPDATE`;
  - validate parent, cycle, depth, and owner;
  - update `parent_id`/`position`; reindex siblings;
  - increment `tree_version`;
  - insert the event row and read back `event_seq`;
  - `COMMIT`;
  - `bus.publish({documentId, eventSeq, treeVersion})` after commit; a
    publish failure is logged and left to catch-up.
- [ ] Run the integration tests and commit.

### Task 3: Tree HTTP API and filtered snapshot

**Files:**
- Create: `packages/server/src/tree/routes.ts`
- Create: `packages/server/src/tree/routes.test.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/index.ts`

**Interfaces:**
- `GET /api/documents/:id/tree` returns `TreeSnapshot` plus `ETag`; a current
  `If-None-Match` returns `304`.
- `POST /api/documents/:id/tree/move` accepts
  `{nodeId, parentId, position}` with `If-Match: "tree-<version>"`; returns
  `{treeVersion, node}`.
- Both routes call `requireDocumentAccess(req, id, 'read')` first; move
  additionally requires owner/`manage_tree`.

- [ ] Write failing route tests with dev tokens:
  - owner gets the full tree;
  - a viewer gets only ACL-visible nodes, with no hidden fields or gaps;
  - a non-owner move returns `403`;
  - a stale `If-Match` returns `409` with the current version;
  - `GET` with the current ETag returns `304`.
- [ ] Implement the routes and mount them from `createApi`.
- [ ] Wire any tree service initialization in `index.ts` only if needed; do
  not start a listener here.
- [ ] Run tests and commit.

### Task 4: One tab-scoped SSE stream and event hub

**Files:**
- Create: `packages/server/src/tree/event-hub.ts`
- Create: `packages/server/src/tree/event-hub.test.ts`
- Create: `packages/server/src/tree/event-stream.ts`
- Create: `packages/server/src/tree/event-stream.test.ts`
- Modify: `packages/server/src/tree/routes.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/index.ts`

**Interfaces:**
- `createTreeEventHub({loadEvents, loadTreeSnapshot})` returns
  `{subscribe, unsubscribe, handleNotification, catchUp, stop}`.
- `subscribe({documents, claims, lastEventSeq, send})`:
  - validates each document through `requireDocumentAccess(..., 'read')` at
    the route, then loads its filtered snapshot for visibility filtering;
  - replays `event_seq > lastEventSeq` for the document set;
  - attaches live notifications;
  - sends a `tree.reset` event when the cursor is too old or visibility
    changed.
- `GET /api/events?documents=:id,:id`:
  - one stream per tab;
  - reads `Last-Event-ID` or `?afterEventSeq=`;
  - sends `id: <event_seq>` and `data: {documentId, treeVersion, event}`;
  - sends a heartbeat comment every 15 s;
  - closes a slow client instead of buffering without bound.
- The hub consumes `TreeEventBus.subscribe`; `PostgresTreeEventBus` is wired in
  `index.ts` and stopped during shutdown.

- [x] Write failing hub tests:
  - replay from an `event_seq` returns only later events for the subscribed
    documents;
  - an event for an unsubscribed document is not sent;
  - a hidden event is delivered as `tree.changed`;
  - a cursor older than retention triggers `tree.reset`;
  - a subscribe/replay/live race does not drop an event.
- [x] Write failing stream tests with a fake response:
  - multiple documents share one stream;
  - `Last-Event-ID` is the global `event_seq`;
  - heartbeat is emitted;
  - no hidden ID/title/position appears.
- [x] Implement the hub and the `/api/events` route.
- [x] Wire the `PostgresTreeEventBus` in `index.ts` and stop it during
  shutdown.
- [x] Run tests and commit.

### Task 5: Multi-instance SSE proof

**Files:**
- Create: `scripts/tree-multi-instance-e2e.mjs`
- Modify: `scripts/multi-instance-e2e.mjs` only if a shared helper is needed.
- Modify: `docker-compose.multi.yml` only if the tree migration is not already
  applied by the harness.

- [x] Start the existing three-instance stack (or two instances) with dev auth.
- [x] Create two trees on instance 1; each has:
  - a visible root;
  - a visible child;
  - a hidden child with a hidden grandchild.
- [x] Connect **one** SSE reader to instance 2 with
  `?documents=tree-a,tree-b` for a limited token.
- [x] Move a visible child in tree A on instance 1; assert the same stream
  receives a `tree.node.moved` event whose payload carries `documentId: tree-a`
  and whose SSE `id` is an `event_seq`.
- [x] Move a visible child in tree B on instance 1; assert the same stream
  receives the tree-B event. This proves one connection per tab multiplexes
  documents.
- [x] Move the hidden child in tree A; assert the stream receives only
  `tree.changed` and no hidden ID/title/position.
- [x] Disconnect/reconnect the SSE reader with `Last-Event-ID`; assert replay
  from the event table for both documents.
- [x] Stop instance 1 mid-stream (or drop its LISTEN connection); assert the
  reader reconnects to instance 2/3 and the catch-up repairs the gap.
- [x] Assert the filtered snapshot from instance 2 has contiguous positions
  and no hidden fields.
- [x] Commit.

### Task 6: Shared-socket and filtered-tree client spike

**Files:**
- Create: `scripts/tree-shared-socket-spike.mjs`
- Create: `apps/web/src/pages/TreeSpikePage.tsx`
- Modify: `apps/web/src/App.tsx` (dev-only route)
- Modify: `apps/web/src/styles.css` (spike styles only)

- [ ] Write the script:
  - create one `HocuspocusProviderWebsocket`;
  - create two `HocuspocusProvider`s with different document names;
  - wrap `globalThis.WebSocket` with a counter before connecting;
  - assert one WebSocket for both providers;
  - edit doc A, assert doc B is unchanged;
  - assert both providers sync after reconnect.
- [ ] Add a manual spike page with:
  - a filtered tree outline (no hidden nodes);
  - two `CollaborativeEditor` instances for two visible sections;
  - a note that the shared-socket editor wrapper is a Phase 1 change.
- [ ] Run the script and record the socket count.
- [ ] Commit.

### Task 7: Spike report and decision

**Files:**
- Create: `docs/superpowers/reviews/2026-12-07-document-tree-spike.md`
- Modify: `docs/superpowers/specs/2026-12-07-document-tree-architecture-design.md`

- [ ] Record:
  - whether one shared WebSocket served both providers;
  - whether the filtered tree leaked any hidden ID/title/position/count;
  - whether multi-instance SSE replay and catch-up passed;
  - whether section moves were metadata-only and visibility changes mounted/
    unmounted providers correctly;
  - any Lexical composition issues.
- [ ] Decide the content transport for Phase 1: separate section documents over
  a shared socket, or Yjs subdocuments.
- [ ] Update the spec's open decisions and status.
- [ ] Run the full gate:
  - `npm run docs:html:check`
  - `npm run typecheck`
  - `TEST_DATABASE_URL=... npm test -w @lexical-collab/server`
  - `npm test -w flowdoc`
  - `npm test -w @lexical-collab/web`
  - `npm run build`
- [ ] Commit.

## Verification

- `TEST_DATABASE_URL=postgres://... npm test -w @lexical-collab/server`
- `npm run typecheck`
- `npm run build`
- `node scripts/tree-multi-instance-e2e.mjs`
- `node scripts/tree-shared-socket-spike.mjs`
- Manual: open the spike page with an owner and a limited user; confirm the
  limited user sees no hidden node, no gap, and receives move events.

## Out of scope for this spike

- Nested sections beyond one level (the schema supports it; the UI does not).
- Cross-section block moves.
- Full Lexical composite editor wiring.
- Template schema 3 and publishing.
- Migrating existing documents or schema-2 templates.
- Block-level edit/comment grants.
- Sealing locked blocks (ADR 0018).
- Production token claims for `nodeRoles`; the spike uses base-role ACLs and
  bare claims.
