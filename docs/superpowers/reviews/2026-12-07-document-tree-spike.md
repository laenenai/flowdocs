# Document tree spike — results and Phase 1 decision

**Date:** 2026-12-08
**Spec:** [`2026-12-07-document-tree-architecture-design.md`](../specs/2026-12-07-document-tree-architecture-design.md)
**Plan:** [`2026-12-07-document-tree-spike.md`](../plans/2026-12-07-document-tree-spike.md)
**Status:** complete; Phase 1 direction accepted

## Decision

**Phase 1 will use separate top-level section documents over one shared
Hocuspocus WebSocket per tab.** Each section keeps its own document ID, Yjs
room, ACL, history, comments, assets, and encryption-key scope. The tree stays
a content-free Postgres control plane.

Yjs subdocuments were rejected for Phase 1. Hocuspocus syncs a container room;
per-subdocument authorization, history, comments, assets, and acceptance are
not existing first-class boundaries. Reusing the document boundary gives those
properties now, and the only new client capability — one socket for many
section providers — is proven below.

## What was built

| Slice | Artifact |
| --- | --- |
| Tree schema, filtered projection, capability intersection | `migrations/0013_document_tree.sql`, `packages/server/src/tree/visibility.ts`, `tree-db.ts` |
| Owner-only metadata move, global event sequence, event bus | `migrations/0014_document_tree_event_seq.sql`, `tree/move.ts`, `tree/event-bus.ts` |
| Tree read/move HTTP API | `tree/routes.ts` |
| One tab-scoped SSE stream, replay hub, reset/visibility filtering | `tree/event-hub.ts`, `tree/event-stream.ts` |
| Three-instance SSE proof | `scripts/tree-multi-instance-e2e.mjs` |
| Shared-socket provider proof | `scripts/tree-shared-socket-spike.mjs` |
| Manual filtered-tree page | `apps/web/src/pages/TreeSpikePage.tsx` |

Commits: `63746bd`, `542b3c7`, `79d8d95`, `8e37100`, `b4391c9`, `bb95ee7`.

## Results

### One shared WebSocket — passed

`scripts/tree-shared-socket-spike.mjs` created one
`HocuspocusProviderWebsocket` and two `HocuspocusProvider`s for different
documents. It wrapped `globalThis.WebSocket` with a counter before connecting.

```text
shared socket: ok (one WebSocket for two providers, count=1)
document isolation: ok (A edited, B unchanged)
reconnect: ok (both providers resynced on one new WebSocket, count=2)
shared-socket spike: all checks passed
```

The reconnect assertion is deliberate: both providers resynced after one new
shared socket, not one socket per provider.

**Two Hocuspocus 4.9 constraints for the Phase 1 wrapper:**

1. A provider constructed with a shared `websocketProvider` does **not** attach
   itself. The wrapper must call `provider.attach()` explicitly; otherwise the
   provider never sends its first auth message.
2. The shared socket must be created with `autoConnect: false` and connected
   after the providers attach. A pre-connected socket calls
   `provider.onOpen()` from `attach()` before `_isAttached` is true, so the
   first auth message is dropped.

Both are implementation details of the wrapper, not reasons to change the
transport decision.

### Filtered tree leaks no structure — passed

- The projection drops a hidden node and its whole subtree, then reindexes
  visible sibling positions from zero.
- Unit and real-Postgres tests assert hidden IDs and labels never appear in the
  snapshot JSON.
- The SSE hub filters against the caller's **current** visibility on every
  event. A hidden node-specific event is delivered as `tree.changed`; during
  replay it may be replaced by a filtered `tree.reset` snapshot.
- Event positions and parent IDs are **projected through the filtered
  snapshot**, never taken from the raw event row. A visible move next to a
  hidden sibling arrives at the caller's visible position, and a raw hidden
  parent ID is never forwarded.
- The three-instance proof moved a hidden child and asserted the stream
  received only `tree.changed`, with no hidden ID, label, or position. It also
  moves a visible child beside a hidden sibling and expects the filtered
  position, not the raw one.
- Snapshot payloads contain only visible IDs, labels, positions, and content
  document pointers. There is no count, progress, or gap field to leak.
- An established stream retains token expiry and rechecks document scope
  during delivery. Expiry, revocation, or leaving the token's bucket/prefix
  closes the transport instead of continuing to deliver filtered data.

Tree suite: 9 files / 37 tests, including the visibility and event-filter cases.

### Multi-instance SSE replay and catch-up — passed

`scripts/tree-multi-instance-e2e.mjs` ran the three-instance compose stack,
seeded two trees, and opened **one** stream on server-2 for both documents:

```text
one tab stream: ok (tree A move, event_seq=1)
multiplexed documents: ok (tree B move on the same stream, event_seq=2)
hidden structure: ok (tree.changed only, event_seq=3)
Last-Event-ID replay: ok (both documents replayed from event_seq 1; hidden recovery via tree.reset)
host stop: ok (server-2 stream closed: terminated)
instance failover: ok (server-3 replayed the move missed while server-2 was down)
filtered snapshot: ok (contiguous positions, no hidden fields on server-3)
missed publish: ok (periodic catch-up delivered a change committed without a bus wake-up)
tree multi-instance e2e: all checks passed
```

This proves the bus is a wake-up only, the Postgres event table is the replay
authority, a client resumes a move missed while its host instance is down, and
the periodic catch-up delivers a committed row whose bus publish never
happened. The hub also has unit coverage for the replay/live race, retention
resets (`tree.reset`), expiry, revocation, and shutdown.

### Metadata-only moves — passed at the control plane

`POST /tree/move` changes only `parent_id` and `position`, reindexes siblings,
increments `tree_version` once, and appends one event. The node ID and
`content_document_id` are stable, so a positional move requires no content copy
and no editor reconnect.

The client-side reorder and visibility mount/unmount path was **not**
exercised in this spike. The manual page renders two visible sections from a
filtered snapshot; it does not apply SSE tree events to the editor list. The
server contract for that path is tested (`tree.changed` or a filtered
`tree.reset`), but the Phase 1 client must still implement:

- in-place reorder for a visible move;
- provider mount/unmount when a node becomes visible or hidden;
- local document-state eviction after a hidden transition.

### Lexical composition — not tested

No composite Lexical editor was wired. The spike page renders two independent
`CollaborativeEditor` instances, each of which still owns its own socket. That
is the known Phase 0 limitation, not a finding about Lexical itself. Composition
issues remain a Phase 1 risk: one composer over section documents, cross-section
selection, undo boundaries, find/replace, and outline drag behavior.

### Review hardening

The final review found and this branch fixes:

- visible move events now carry filtered positions/parents, not raw ones;
- replay never forwards a hidden raw parent ID;
- token expiry and document-scope revocation close an open stream;
- move depth validates the moved subtree's height, not only the target parent;
- retention resets run inside the per-subscriber flush mutex;
- hub shutdown ends every SSE transport;
- tree ETags cover the projection and are `private`/`Vary: Authorization`;
- deleting section content through the ordinary document API returns `409`
  until an explicit tree-delete command exists;
- the multi-instance proof now commits a change without a bus publish and
  asserts periodic catch-up delivers it;
- `/dev/tree-spike` is development-only and has an owner/viewer selector.

### Known limitations

- No tree-create/rename/delete HTTP API in this slice; the harness seeds trees
  with SQL.
- No event-retention job; the retention floor is injected in unit tests.
- The hub reloads the filtered snapshot per event to close ACL-revocation
  windows. This is deliberate at tree-event volume, but a large page would
  benefit from a batched visibility read.
- `tree.reset` is an SSE event name; clients must handle it alongside
  `data.event`.
- The ordinary document API refuses to delete a section content document
  (`409 TreeContentInUse`), but the schema still cascades if a content
  document is deleted directly through SQL. A future tree-delete migration
  should add the same-tree parent FK and unique content-ownership constraint,
  and perform subtree deletion explicitly with an event.
- One stream per tab and one shared socket per tab are server/provider proven,
  but the web app does not yet use either at the editor-list level.

## Phase 1 work

1. Add the shared-socket editor wrapper (provider attach + connect ordering).
2. Apply tree events in the client: reorder, mount/unmount, reset, refetch.
3. Add tree CRUD endpoints and owner-only structure editing.
4. Build the composite section editor and test selection, undo, find/replace,
   and outline drag across section boundaries.
5. Add event retention and the `tree.reset` retention path in production.
6. Migrate existing flat documents and schema-2 templates behind a feature flag.

## Verification

```text
npm run typecheck
npm run docs:html:check
TEST_DATABASE_URL=... npm test -w @lexical-collab/server
npm test -w flowdoc
npm test -w @lexical-collab/web
npm run build
node scripts/tree-multi-instance-e2e.mjs
node scripts/tree-shared-socket-spike.mjs
```

Results: server 100 files / 1567 tests green; flowdoc 30 files / 192 tests
green; web 3 files / 104 tests green; docs check, typecheck, and build green.

The manual page was typechecked and built, but was not opened against a live
owner/limited-user pair in this run; the automated visibility and SSE proofs
cover the same server behavior.
