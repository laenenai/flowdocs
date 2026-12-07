# Tree history and time travel: append-only structure with owner restore

**Status:** draft for review
**Date:** 2026-12-08
**Related:** [`2026-12-07-document-tree-architecture-design.md`](2026-12-07-document-tree-architecture-design.md), [`2026-12-07-document-tree-spike.md`](../reviews/2026-12-07-document-tree-spike.md)
**Decision in one line:** every tree mutation appends an event and an immutable
full-tree snapshot; owners can browse structure history and restore a previous
version as a new version, without touching section content or current ACLs.

**Phasing:** Phase 1a ships history and restore for the mutation that exists
today (move) plus the baseline snapshot, on a real tree page. Create, rename,
delete, visibility, and ACL commands — and the events they write — arrive in
Phase 1b. The snapshot and event contracts are built now so 1b adds callers,
not schema.

## Intent

An owner needs to answer two questions about a document tree:

1. **History:** who changed the structure, what changed, and when?
2. **Time travel:** what did the tree look like at version N, and can I put the
   structure back?

Section content already has its own history: each section is an ordinary
FlowDoc document with `document_versions`, actor metadata, timestamps, and a
restore endpoint. This design does **not** duplicate or change content history.
It gives the tree control plane the same audit and restore capability for
structure and labels. Node ACLs are recorded in history for audit, but restore
does **not** reapply them.

## Scope and phasing

The feature is split so history is not blocked on the full structure-editing
surface.

### Phase 1a — history and time travel for moves

- Snapshot table, snapshot write helper, and baseline backfill.
- Every **move** appends one event and one snapshot (the only structural
  mutation that exists today).
- Owner-only history list, version detail with diff, and restore.
- Restore appends a new `tree_version`, a `tree.restored` event, and a
  `source: "restore"` snapshot.
- A production tree page: filtered outline, mounted section editors, and an
  owner-only history panel. The `/dev/tree-spike` page stays a manual aid.
- Delete semantics fixed now: a section delete detaches its node and retains
  the content document. The delete command itself ships in 1b.
- Tree-container deletion is rejected and audit rows are protected by
  `ON DELETE RESTRICT`.

### Phase 1b — complete structural mutations

- Owner commands and events for create, rename, delete (detach), visibility,
  and ACL changes.
- Each command calls the same snapshot/event helper introduced in 1a.
- No schema change: the event vocabulary and snapshot format already cover
  these types.

Phase 1a is the deliverable in the plan that follows this design. Phase 1b is
recorded here so the 1a contracts do not have to change later.

## Goals

- Record every structural mutation in an append-only event log. Phase 1a
  records moves and restores; Phase 1b adds create, rename, delete,
  visibility/ACL change.
- Store an immutable, complete tree snapshot for every `tree_version`.
- Let an owner list structure history with actor, time, and change summary.
- Let an owner view the exact tree at a historical version.
- Let an owner restore a historical structure. Restore appends a new version;
  it never rewrites or deletes history.
- Restore structure and labels only. Surviving nodes keep their current ACLs;
  re-added nodes get a non-owner-empty ACL. Content is never restored.
- Keep section content untouched by tree restore. Section content versions
  remain on their existing per-document history path.
- Deleting a section detaches its node and retains its content document, so a
  restore can reattach it.
- Keep hidden structure hidden from non-owners. History and restore are
  owner-only in v1.
- Preserve history when a tree is deleted or archived: no silent cascade of
  audit rows.

## Non-goals

- Content time travel or a single “whole document at time T” view.
- Restoring section content, comments, history, or assets.
- Reapplying historical node ACLs on restore (1a keeps current ACLs).
- Create, rename, delete, visibility, and ACL commands in Phase 1a; those are
  Phase 1b.
- Non-owner history or filtered historical outlines.
- Collaborative structure editing.
- History on `/dev/tree-spike` as the shipped surface.
- Retention pruning in v1; snapshots and events are kept indefinitely.
- Cross-tree restore or moving a snapshot between trees.
- Template-fixed structure rules; restore must add those checks when templates
  become tree-aware.
- A general-purpose event bus/outbox. The event table is the durable history;
  SSE wake-ups remain best-effort.

## Anti-goals

- Rewriting or deleting `document_tree_events` or `document_tree_snapshots`.
- Restoring by bulk-updating current rows without appending a new version.
- Storing snapshots only in the browser or only in memory.
- Reconstructing structure by reversing events when an exact snapshot exists.
- Exposing deleted or hidden nodes to non-owners through history.
- Using a Yjs document as the tree history source of truth.
- Restoring content when the owner asked to restore structure.
- Reopening or revoking access by replaying historical ACLs.

## Constraints

- Postgres is the source of truth for tree structure, events, snapshots, and
  node ACLs.
- `tree_version` remains the per-document structure version; `event_seq`
  remains the global SSE cursor.
- The tree is small and structural changes are infrequent. A full snapshot per
  version is acceptable; measure before adding compaction.
- Content document IDs are stable across moves. Restore must preserve them.
- All history and restore endpoints require the owner role.
- No new product dependency is required.

## Current state

The spike shipped:

- `document_tree_events` with `event_seq`, `tree_version`, node/parent/position,
  payload, actor, and timestamp;
- one event per move, inserted in the move transaction;
- owner-only `POST /tree/move` with `If-Match`;
- one tab-scoped SSE stream with replay and filtering;
- no snapshot table, no history API, no restore, and events only for moves.

Existing trees cannot have pre-spike history reconstructed. The first snapshot
is a **baseline** at the tree's current version.

## Approaches considered

### A. Replay-only event sourcing

Rebuild version N by replaying events from the beginning.

- **Pros:** no snapshot table; smallest write path.
- **Cons:** history reads grow with age; deleted-node reconstruction depends on
  complete old/new payloads; restore must validate a replayed guess rather than
  an exact recorded state.
- **Verdict:** rejected. Correctness and read latency matter more than one
  snapshot write.

### B. Immutable snapshot per tree version

Append one full-tree snapshot per mutation, in the same transaction as the
version bump and event.

- **Pros:** exact time travel; simple reads; audit log remains independent;
  restore compares exact states; trees are small.
- **Cons:** one JSON write per structural change; snapshots grow with history.
- **Verdict:** chosen.

### C. Temporal node rows

Add `valid_from` / `valid_to` to `document_nodes` and close/reopen rows on every
mutation.

- **Pros:** SQL-native time slices; easy joins with content version timestamps.
- **Cons:** every current-state read and index changes; move/reindex logic
  becomes temporal; more invasive than the feature justifies.
- **Verdict:** rejected for v1.

## Design

### 1. Snapshot storage

New table:

```sql
CREATE TABLE document_tree_snapshots (
  document_id  text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  tree_version bigint NOT NULL CHECK (tree_version > 0),
  source       text NOT NULL CHECK (source IN ('mutation', 'backfill', 'restore')),
  snapshot     jsonb NOT NULL,
  actor_id     text,
  actor_name   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, tree_version)
);

CREATE INDEX document_tree_snapshots_history_idx
  ON document_tree_snapshots (document_id, tree_version DESC);
```

`snapshot` is the complete **unfiltered** tree, including node ACLs:

```json
{
  "schema": 1,
  "rootId": "node-root",
  "nodes": [
    {
      "id": "node-root",
      "parentId": null,
      "position": 0,
      "kind": "section",
      "label": "Agreement",
      "contentDocumentId": "doc-content-root",
      "acl": {"viewer": ["read"], "owner": ["read", "edit", "manage_tree"]}
    }
  ]
}
```

The snapshot is unfiltered because only owners can read history and restore.
Node ACLs are recorded so history can show who could see what, and so a future
feature can offer ACL restore. **Restore in Phase 1a does not reapply them.**
Current-state reads keep using the filtered projection.

Snapshots are written in the same transaction as the `tree_version` increment
and the event insert. A shared helper owns this sequence so move (1a) and
create, rename, delete, visibility, and ACL (1b) cannot drift.

### 2. Event log

Every structural mutation appends one event. The vocabulary is defined now;
Phase 1a wires `tree.node.moved` and `tree.restored`, and Phase 1b wires the
rest:

- `tree.node.created` (1b)
- `tree.node.moved` (1a)
- `tree.node.renamed` (1b)
- `tree.node.deleted` (1b; detach semantics below)
- `tree.node.visibility` (1b)
- `tree.node.acl` (1b)
- `tree.restored` (1a)
- `tree.changed` remains the safe delivery fallback.

Event payloads should include the old and new values needed for an audit
summary, not just the new state. Examples:

```json
{"type":"tree.node.moved","treeVersion":43,"nodeId":"n1","from":{"parentId":"root","position":1},"to":{"parentId":"root","position":3},"at":"..."}
{"type":"tree.node.renamed","treeVersion":44,"nodeId":"n1","from":"Legal","to":"Legal review","at":"..."}
{"type":"tree.node.deleted","treeVersion":45,"nodeId":"n1","node":{"id":"n1","parentId":"root","position":2,"label":"Legal","contentDocumentId":"doc-1","acl":{...}},"at":"..."}
{"type":"tree.restored","treeVersion":46,"restoredFrom":41,"at":"..."}
```

The event table stays append-only. Restore uses the target snapshot for state;
events provide the human-readable history.

**Delete detaches, it does not destroy.** `tree.node.deleted` removes the node
from `document_nodes` and retains the section's content document. The event and
the next snapshot keep the node's content-document ID, label, position, and
historical ACL. That is what lets a later restore reattach the section if its
content still exists. Deleting the content document itself is a separate,
explicit document action.

### 3. History read API

Owner-only. All reads apply `requireDocumentAccess(..., 'owner')`.

```http
GET /api/documents/:id/tree/history?limit=50&beforeVersion=42
```

Returns newest first:

```json
{
  "versions": [
    {
      "treeVersion": 43,
      "source": "mutation",
      "actor": {"id": "owner-1", "name": "Ada"},
      "createdAt": "2026-12-08T10:00:00.000Z",
      "summary": "Moved “Legal review” after “Appendix”",
      "eventType": "tree.node.moved",
      "nodeId": "n1"
    }
  ],
  "nextBeforeVersion": 42
}
```

```http
GET /api/documents/:id/tree/versions/:version
```

Returns the recorded snapshot, its actor/time, and a diff against the current
tree:

```json
{
  "treeVersion": 41,
  "createdAt": "...",
  "source": "mutation",
  "snapshot": {"schema":1,"rootId":"...","nodes":[...]},
  "diff": {
    "added": ["n2"],
    "removed": ["n3"],
    "moved": ["n1"],
    "renamed": ["n4"]
  }
}
```

The diff is computed server-side from the two snapshots. Small trees keep this
cheap and testable; the browser does not need to own structural diff logic.

History lists snapshots. Events before a tree's baseline are not shown because
they have no exact state to restore. The baseline row is labelled
`source: "backfill"`.

### 4. Restore command

```http
POST /api/documents/:id/tree/restore
If-Match: "tree-43"
Content-Type: application/json

{"version": 41}
```

Owner-only. `If-Match` is the current `tree_version`, so a preview cannot be
applied over a newer tree.

Transaction:

1. `SELECT tree_version FROM document_trees ... FOR UPDATE`.
2. Reject a stale `If-Match` with `409 TreeVersionConflict`.
3. Load the target snapshot (`404 TreeVersionNotFound` if absent).
4. Validate the snapshot:
   - one root, valid parent graph, no cycles;
   - depth <= `MAX_TREE_DEPTH`;
   - unique node IDs, unique content-document ownership;
   - sibling positions unique and non-negative;
   - every `content_document_id` still exists.
5. Replace the current node set with the target snapshot:
   - delete current `document_nodes` for the tree;
   - insert target nodes root-first with their stable IDs, labels, positions,
     and content-document IDs;
   - **ACL policy:** a node whose ID already existed keeps its **current** ACL;
     a node being re-added (absent from the current tree) gets its historical
     label/position and a **non-owner-empty** ACL. The owner keeps owner access
     so the restored node is manageable;
   - content documents are never touched.
6. Increment `tree_version`.
7. Append `tree.restored` with `restoredFrom`.
8. Append the restored snapshot with `source: "restore"` and the new version.
   The snapshot records the ACLs actually written, not the historical ones.
9. Commit, then publish the bus wake-up.

Restore is a no-op when the target version equals the current version: return
the current tree without writing a new event or snapshot.

If a content document was deleted, return `409 TreeRestoreMissingContent` with
the missing content-document IDs. No tree rows change.

Restore restores order, hierarchy, and labels. It deliberately does **not**
reopen or revoke access: restoring old ACLs could silently expose a section to
people who lost access, or cut off people who gained it, and it would force
live provider teardown mid-session. The UI must say that permissions and
content are unchanged; only structure and labels are restored.

### 5. Delivery semantics

Restore is a normal tree mutation for SSE:

- After commit, the writer publishes the normal bus wake-up.
- The event log row is `tree.restored`.
- The owner receives a node-free `tree.restored` event with
  `restoredFrom`.
- Non-owners receive `tree.changed` rather than `tree.restored`, because the
  source version is structure history they cannot see.
- Clients refetch or reset the filtered tree snapshot. No content provider is
  reloaded.

### 6. Authorization and safety

- History, version reads, and restore are owner-only in v1.
- Non-owners continue to receive only their current filtered tree and
  `tree.changed`/`tree.reset` events.
- A deleted node or a node hidden today never appears in a non-owner response.
- The owner is authorized to see deleted structure because the owner can
  already administer the whole tree.
- Historical content is not served. If the historical UI links to a section,
  it opens that section's current content, clearly labelled.
- The ordinary document-delete route must reject deleting a tree container and
  a section content document:
  - `409 TreeContainerDeleteNotSupported` for a tree container until an
    explicit archive/tree-delete command exists;
  - `409 TreeContentInUse` for section content (already implemented).
- Database foreign keys for `document_trees`, `document_tree_events`, and
  `document_tree_snapshots` must restrict container deletion so audit rows
  cannot be silently cascaded away.

### 7. Baseline and migration

New migration:

- create `document_tree_snapshots`;
- change the tree-container and event FKs to `ON DELETE RESTRICT`;
- backfill one snapshot per existing tree at its current `tree_version`, with
  `source = 'backfill'`.

Backfill snapshot:

```sql
INSERT INTO document_tree_snapshots
  (document_id, tree_version, source, snapshot)
SELECT
  t.document_id,
  t.tree_version,
  'backfill',
  jsonb_build_object(
    'schema', 1,
    'rootId', (
      SELECT n.id FROM document_nodes n
       WHERE n.document_id = t.document_id AND n.parent_id IS NULL
    ),
    'nodes', COALESCE((
      SELECT jsonb_agg(
               jsonb_build_object(
                 'id', n.id,
                 'parentId', n.parent_id,
                 'position', n.position,
                 'kind', n.kind,
                 'label', n.label,
                 'contentDocumentId', n.content_document_id,
                 'acl', n.acl
               )
               ORDER BY n.parent_id NULLS FIRST, n.position, n.id
             )
        FROM document_nodes n
       WHERE n.document_id = t.document_id
    ), '[]'::jsonb)
  )
FROM document_trees t
ON CONFLICT (document_id, tree_version) DO NOTHING;
```

Existing trees have no earlier snapshot. Their history starts at the baseline
version. Earlier move events remain in the log as audit-only records, but they
are not restorable.

### 8. UI

Phase 1a ships on a real tree page, not `/dev/tree-spike`. The page renders,
for any permitted viewer, the filtered outline and mounts section editors
through the shared socket. Owners additionally get a history panel; everyone
else does not see the entry point.

Owner-only history panel:

- version list, newest first: actor, relative time, summary;
- select a version: read-only outline preview, with added/removed/moved/renamed
  sections marked;
- a banner: “Showing structure from version N. Content and permissions are
  current.”
- Restore button with confirmation:
  - “Restore structure from version N? This changes section order, hierarchy,
    and labels. Section content and permissions are not changed. Sections that
    are re-added start with no access for non-owners.”
- after restore: current tree updates, history gains a new version, SSE carries
  the restore to other open tabs.

The historical outline is structure only. It does not mount section editors.
Selecting a section in a historical outline opens its current content in the
normal editor, clearly labelled as current.

### 9. Testing

Unit:

- snapshot serialization/deserialization;
- snapshot validation (root, cycle, depth, positions, duplicate IDs);
- diff computation for added/removed/moved/renamed;
- history summary formatting.

Real-Postgres integration:

- every Phase 1a mutation (move, restore) writes exactly one event and one
  snapshot at the new version;
- baseline backfill writes one snapshot for an existing tree;
- history list is owner-only, newest-first, paginated;
- version detail returns the exact historical node set and diff;
- restore reproduces the target structure and labels exactly, with a new
  version;
- restore keeps surviving nodes' current ACLs and gives re-added nodes a
  non-owner-empty ACL;
- restore appends `tree.restored` and a new snapshot; prior rows are unchanged;
- stale `If-Match` returns `409`;
- missing content document returns `409` and changes nothing;
- restore is a no-op at the current version;
- tree-container delete is rejected and audit rows survive;
- non-owner history/restore returns `403`;
- restore publishes one bus wake-up and SSE emits `tree.restored` to the owner
  and `tree.changed` to others.

Phase 1b adds: create/rename/delete/visibility/ACL each write one event and one
snapshot; delete detaches the node and retains its content document.

UI:

- the real tree page renders the filtered outline and mounts editors;
- owner sees history; non-owner does not;
- preview marks changes;
- restore confirmation and post-restore refresh;
- content editors are not mounted in historical mode;
- the `/dev/tree-spike` page is not required for any of this.

## Risks

- Snapshot JSON grows with tree size and history. Trees are small in v1; add
  compaction only after measuring.
- Re-adding a section restores its label but not its old access, so people who
  could see it before may not see it after. The confirmation says this
  explicitly; the owner can grant access afterward.
- Delete detaches content. Orphaned content documents accumulate until the
  owner deletes them; this is deliberate (never surprise-delete content) but
  needs an owner-visible way to find them in Phase 1b.
- Restore replaces the node set. A bug in validation could create a broken
  parent graph; validation and integration tests are mandatory.
- Existing trees have no pre-baseline time travel. This must be visible in the
  UI.
- A restore while another owner is editing the tree is serialized by the tree
  row lock and rejected by `If-Match`.
- Tree-container deletion must be blocked before this ships, or history can be
  lost through the ordinary document API.

## Rollout

1. **Phase 1a:** create snapshots from this point forward; backfill a baseline
   for existing trees; ship the real tree page with owner-only history and
   read-only time travel.
2. Enable restore after the restore integration tests and the delete guard pass.
3. **Phase 1b:** add create, rename, delete (detach), visibility, and ACL
   commands on the same helper and event vocabulary.
4. Keep content history unchanged; link to it per section.

**Rollout amendment (2026-12-08):** Phase 1a merges with history and restore
enabled because the restore integration tests, delete guard, and multi-instance
proof are green, satisfying the enablement condition above. No separate
application feature flag is introduced; staged deployments can gate the history
and restore routes at the deployment layer.

## Open decisions

None for Phase 1a. Content time travel, non-owner history, ACL restore,
template-fixed restore rules, a delete/orphan cleanup UI, and snapshot
retention are explicitly later work.
