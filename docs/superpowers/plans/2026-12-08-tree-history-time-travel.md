# Tree History and Time Travel (Phase 1a) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship owner-only tree structure history and restore for moves plus the baseline snapshot, on a real tree page with one shared collaboration socket per tab.

**Architecture:** Every tree mutation writes one append-only `document_tree_events` row and one immutable full-tree snapshot in `document_tree_snapshots`, in the same transaction as the `tree_version` bump. History reads snapshots; restore validates a target snapshot, replaces the current node set, appends a new version, and never rewrites history. Restore restores hierarchy, order, and labels only: surviving nodes keep current ACLs, re-added nodes get an empty ACL. The web page renders the filtered outline, mounts section editors through one shared Hocuspocus WebSocket, and gives owners a history/restore panel. Create/rename/delete/visibility/ACL commands are Phase 1b.

**Tech Stack:** TypeScript, Express 5, Postgres (`pg`), Hocuspocus 4.9, Yjs, Vitest, React 19, existing dev/JWT auth, SSE over `fetch` streams.

**Spec:** `docs/superpowers/specs/2026-12-08-tree-history-time-travel-design.md`

## Global Constraints

- Tree history covers **structure and labels only**. Section content history stays on `document_versions`; no content code changes.
- History, version detail, and restore are **owner-only**. Current tree reads stay filtered by the caller's current authorization.
- Restore **appends** a new `tree_version` and `tree.restored` event. It never updates or deletes existing events/snapshots.
- Restore **does not reapply historical ACLs**. A node present in the current tree keeps its current ACL; a node being re-added gets an empty ACL (`{}`), which grants nothing to non-owners.
- Deleting a section **detaches** its node and retains its content document. The delete command itself is Phase 1b; Phase 1a only fixes the contract and guards.
- Ordinary deletion of a **tree container** must return `409 TreeContainerDeleteNotSupported`. Tree/event/snapshot foreign keys use `ON DELETE RESTRICT`.
- No outbox/relay. `document_tree_events` is the durable log; the `TreeEventBus`/`pg_notify` wake-up remains best-effort and catch-up repairs misses.
- One full snapshot per `tree_version`; trees are small, so no compaction in Phase 1a.
- No new product dependency. Use `pg`, `express`, `@hocuspocus/provider` (already in `flowdoc`), React, and `fetch`.
- Phase 1a ships on a real `/tree/:id` page, not `/dev/tree-spike`.
- Server integration tests gate on `TEST_DATABASE_URL` and require migrations through `0015`.
- Every task ends with its focused tests passing and a commit.

## Review Focus

- A restore with a stale `If-Match` must return `409 TreeVersionConflict` and touch nothing; concurrent restores serialize on the `document_trees` row lock.
- A restore whose target references a deleted content document must return `409 TreeRestoreMissingContent`, list every missing id, and roll back the node replacement completely.
- Re-adding a section must not reopen its historical ACL, and restoring must not revoke a surviving section's current ACL. The written snapshot must record the ACLs actually applied.
- A non-owner SSE subscriber must never receive `tree.restored` with `restoredFrom`; that event becomes `tree.changed`. Owners receive `tree.restored`.
- A malformed or hand-edited snapshot (cycle, disconnected node, duplicate content document, missing parent, wrong root) must be rejected before any current node is deleted.
- Attempting to delete a tree container through the ordinary document route must return `409` and leave events/snapshots intact.

---

### Task 1: Snapshot schema, restrictive FKs, and baseline backfill

**Files:**
- Create: `migrations/0015_document_tree_history.sql`
- Create: `migrations/0015_document_tree_history.down.sql`
- Modify: `packages/server/src/tree/tree-db.ts`
- Create: `packages/server/src/tree/test-fixtures.ts`
- Create: `packages/server/src/tree/schema.integration.test.ts`
- Modify: `packages/server/src/tree/move.integration.test.ts` (cleanup only)
- Modify: `packages/server/src/tree/event-store.integration.test.ts` (cleanup only)
- Modify: `packages/server/src/tree/tree-db.integration.test.ts` (cleanup only)

**Interfaces:**
- Produces: table `document_tree_snapshots(document_id, tree_version, source, snapshot, actor_id, actor_name, created_at)` with PK `(document_id, tree_version)`.
- Produces: `isTreeContainer(documentId: string, db?: Queryable): Promise<boolean>`.
- Produces: `deleteTreeFixtures(documentIds: string[]): Promise<void>` for tests.
- Produces: `type Queryable = Pick<PoolClient, 'query'>` in `tree-db.ts`; `loadTreeRows`, `loadTreeVersion`, and `loadFilteredTree` accept it.

- [ ] **Step 1: Write the failing schema test**

Create `schema.integration.test.ts`:

```typescript
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import {afterAll, describe, expect, it} from 'vitest';
import {pool} from '../db.js';
import {isTreeContainer} from './tree-db.js';

describe.skipIf(!TEST_DATABASE_URL)('tree history schema', () => {
  afterAll(async () => { await pool.end(); });

  it('creates the snapshot table and restricts tree-container deletion', async () => {
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_tree_snapshots'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'document_id', 'tree_version', 'source', 'snapshot',
      'actor_id', 'actor_name', 'created_at',
    ]);

    const container = randomUUID();
    const content = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO documents (id, bucket, key, title) VALUES
           ($1, 'default', $2, 'Tree'), ($3, 'default', $4, 'Content')`,
        [container, `schema/${container}`, content, `schema/${content}`],
      );
      await client.query('INSERT INTO document_trees (document_id) VALUES ($1)', [container]);
      await expect(
        client.query('DELETE FROM documents WHERE id = $1', [container]),
      ).rejects.toMatchObject({code: '23503'});
      expect(await isTreeContainer(container, client)).toBe(true);
      expect(await isTreeContainer(content, client)).toBe(false);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/schema.integration.test.ts`

Expected: FAIL because `document_tree_snapshots` and `isTreeContainer` do not exist.

- [ ] **Step 3: Write the migration**

`0015_document_tree_history.sql`:

```sql
CREATE TABLE IF NOT EXISTS document_tree_snapshots (
  document_id  text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  tree_version bigint NOT NULL CHECK (tree_version > 0),
  source       text NOT NULL CHECK (source IN ('mutation', 'backfill', 'restore')),
  snapshot     jsonb NOT NULL,
  actor_id     text,
  actor_name   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, tree_version)
);

CREATE INDEX IF NOT EXISTS document_tree_snapshots_history_idx
  ON document_tree_snapshots (document_id, tree_version DESC);

ALTER TABLE document_trees
  DROP CONSTRAINT IF EXISTS document_trees_document_id_fkey;
ALTER TABLE document_trees
  ADD CONSTRAINT document_trees_document_id_fkey
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT;

ALTER TABLE document_tree_events
  DROP CONSTRAINT IF EXISTS document_tree_events_document_id_fkey;
ALTER TABLE document_tree_events
  ADD CONSTRAINT document_tree_events_document_id_fkey
  FOREIGN KEY (document_id) REFERENCES document_trees(document_id) ON DELETE RESTRICT;

ALTER TABLE document_nodes
  DROP CONSTRAINT IF EXISTS document_nodes_content_document_id_fkey;
ALTER TABLE document_nodes
  ADD CONSTRAINT document_nodes_content_document_id_fkey
  FOREIGN KEY (content_document_id) REFERENCES documents(id) ON DELETE RESTRICT;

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

`0015_document_tree_history.down.sql` drops the snapshot table and restores the three FKs to `ON DELETE CASCADE` using the same constraint names.

- [ ] **Step 4: Add `isTreeContainer` and the shared query type**

In `tree-db.ts`:

```typescript
import type {PoolClient} from 'pg';

export type Queryable = Pick<PoolClient, 'query'>;

export async function isTreeContainer(
  documentId: string,
  db: Queryable = pool,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM document_trees WHERE document_id = $1 LIMIT 1`,
    [documentId],
  );
  return (result.rowCount ?? 0) > 0;
}
```

Replace the local `type Db = Pick<Pool, 'query'>` with `Queryable` for `loadTreeRows`, `loadTreeVersion`, and `loadFilteredTree`.

- [ ] **Step 5: Add the test cleanup helper and use it**

Create `test-fixtures.ts`:

```typescript
import {pool} from '../db.js';

/** Removes tree fixtures in FK order: snapshots/events/nodes before the tree, documents last. */
export async function deleteTreeFixtures(documentIds: string[]): Promise<void> {
  await pool.query(
    'DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_nodes WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_trees WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [documentIds]);
}
```

Replace each `DELETE FROM documents WHERE id = ANY(...)` cleanup in the three tree integration tests with `await deleteTreeFixtures(documentIds)`.

- [ ] **Step 6: Apply the migration to the test database**

Run: `DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm run db:migrate`

Expected: `0015_document_tree_history` applied.

- [ ] **Step 7: Run the schema test to verify it passes**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/schema.integration.test.ts`

Expected: PASS.

- [ ] **Step 8: Run the existing tree integration tests**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/move.integration.test.ts src/tree/event-store.integration.test.ts src/tree/tree-db.integration.test.ts`

Expected: PASS. Cleanup no longer hits the restrictive FKs.

- [ ] **Step 9: Commit**

```bash
git add migrations/0015_document_tree_history.sql migrations/0015_document_tree_history.down.sql \
  packages/server/src/tree/tree-db.ts packages/server/src/tree/test-fixtures.ts \
  packages/server/src/tree/schema.integration.test.ts \
  packages/server/src/tree/move.integration.test.ts \
  packages/server/src/tree/event-store.integration.test.ts \
  packages/server/src/tree/tree-db.integration.test.ts
git commit -m "feat(tree): add immutable snapshot storage and protect audit history"
```

---

### Task 2: Snapshot model, validation, diff, and insert order

**Files:**
- Create: `packages/server/src/tree/snapshot.ts`
- Create: `packages/server/src/tree/snapshot.test.ts`
- Modify: `packages/server/src/tree/types.ts`

**Interfaces:**
- Produces:

```typescript
export type SnapshotNode = {
  id: string;
  parentId: string | null;
  position: number;
  kind: 'section';
  label: string;
  contentDocumentId: string;
  acl: NodeAcl;
};

export type TreeSnapshotState = {
  schema: 1;
  rootId: string;
  nodes: SnapshotNode[];
};

export type TreeDiff = {
  added: string[];
  removed: string[];
  moved: string[];
  renamed: string[];
};

export function buildTreeSnapshot(rows: readonly TreeNodeRow[]): TreeSnapshotState;
export function parseTreeSnapshot(value: unknown): TreeSnapshotState;
export function validateTreeSnapshot(snapshot: TreeSnapshotState): void;
export function diffTreeSnapshots(from: TreeSnapshotState, to: TreeSnapshotState): TreeDiff;
export function orderSnapshotNodes(snapshot: TreeSnapshotState): SnapshotNode[];
```

- Produces in `types.ts`: `TreeEventType` includes `'tree.restored' | 'tree.node.acl'`; `TreeEvent` gains `restoredFrom?: number`.

- [ ] **Step 1: Write the failing model tests**

In `snapshot.test.ts`, cover:
- `buildTreeSnapshot` maps rows, preserves ACLs, and returns `schema: 1`.
- `parseTreeSnapshot` rejects a non-object, wrong schema, missing `rootId`, and a non-array `nodes` with `HttpError` code `TreeSnapshotInvalid`.
- `validateTreeSnapshot` rejects: no root, two roots, `rootId` mismatch, missing parent, cycle, disconnected node, depth 17, duplicate node id, duplicate content document id, negative/duplicate sibling position, empty label.
- `diffTreeSnapshots(current, target)` reports added/removed/moved/renamed in the direction current → target.
- `orderSnapshotNodes` returns root-first pre-order even when input is shuffled.

Use a small fixture builder in the test:

```typescript
function snapshotOf(nodes: Array<Partial<SnapshotNode> & Pick<SnapshotNode, 'id'>>): TreeSnapshotState {
  return {
    schema: 1,
    rootId: nodes[0]!.id,
    nodes: nodes.map((node, index) => ({
      parentId: index === 0 ? null : 'root',
      position: index,
      kind: 'section',
      label: node.id,
      contentDocumentId: `content-${node.id}`,
      acl: {},
      ...node,
    })),
  };
}
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/snapshot.test.ts`

Expected: FAIL because `./snapshot.js` has no exports.

- [ ] **Step 3: Implement the snapshot model**

`buildTreeSnapshot` throws `Error('Tree has no root')` when no row has `parentId === null`.

`parseTreeSnapshot` checks the envelope only, then calls `validateTreeSnapshot`.

`validateTreeSnapshot`:
- `schema === 1`; one and only one node with `parentId === null`; it equals `rootId`.
- every non-root `parentId` resolves; walking parents reaches the root within `nodes.length` steps.
- every node reaches the root (reject disconnected nodes).
- depth (root = 1) is at most `16`.
- ids and content document ids are unique.
- positions are non-negative integers and unique per parent.
- labels are non-empty and `kind === 'section'`.
- `acl` is a plain object, not an array or `null`.
Throw `new HttpError(409, 'The recorded tree snapshot is invalid', 'TreeSnapshotInvalid')` on any failure.

`diffTreeSnapshots(from, to)` compares by id; `moved` means the same id has a different `parentId` or `position`; `renamed` means a different `label`. Sort every array.

`orderSnapshotNodes` groups children by parent, sorts siblings by `position` then `id`, and walks depth-first from `rootId`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/tree/snapshot.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/snapshot.ts packages/server/src/tree/snapshot.test.ts packages/server/src/tree/types.ts
git commit -m "feat(tree): validate and diff immutable tree snapshots"
```

---

### Task 3: Version writer and move snapshots

**Files:**
- Create: `packages/server/src/tree/version-writer.ts`
- Modify: `packages/server/src/tree/move.ts`
- Modify: `packages/server/src/tree/tree-db.ts` (only if `Queryable` needs widening)
- Modify: `packages/server/src/tree/move.integration.test.ts`
- Create: `packages/server/src/tree/version-writer.integration.test.ts`

**Interfaces:**
- Produces:

```typescript
export type TreeSnapshotSource = 'mutation' | 'backfill' | 'restore';

export async function ensureTreeSnapshot(
  client: PoolClient,
  input: {documentId: string; treeVersion: number},
): Promise<TreeSnapshotState>;

export async function buildCurrentTreeSnapshot(
  client: PoolClient,
  documentId: string,
): Promise<TreeSnapshotState>;

export async function writeCurrentTreeSnapshot(
  client: PoolClient,
  input: {
    documentId: string;
    treeVersion: number;
    source: TreeSnapshotSource;
    actor?: Actor;
  },
): Promise<TreeSnapshotState>;

export async function writeTreeVersion(
  client: PoolClient,
  input: {
    documentId: string;
    treeVersion: number;
    source: TreeSnapshotSource;
    actor: Actor;
    event: TreeEvent;
    snapshot: TreeSnapshotState;
  },
): Promise<{eventSeq: number; createdAt: string}>;
```

- Consumes: `buildTreeSnapshot`, `loadTreeRows`, `TreeSnapshotState`.

- [ ] **Step 1: Write the failing integration test**

In `version-writer.integration.test.ts`, seed a tree with `createTree` and `insertNode`, then:
- `ensureTreeSnapshot(client, {documentId, treeVersion: 1})` inserts one `source='backfill'` snapshot at v1.
- A second call is a no-op (`ON CONFLICT DO NOTHING`).
- `writeTreeVersion` at v2 inserts one event and one `source='mutation'` snapshot, returns a positive `eventSeq`, and the snapshot JSON contains the seeded root and children.

Assert with SQL, then clean up with `deleteTreeFixtures`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/version-writer.integration.test.ts`

Expected: FAIL because `./version-writer.js` does not exist.

- [ ] **Step 3: Implement the writer**

`buildCurrentTreeSnapshot` loads rows through the same client and builds the snapshot without writing. `writeCurrentTreeSnapshot` builds and inserts with `ON CONFLICT (document_id, tree_version) DO NOTHING`. `ensureTreeSnapshot` delegates with `source: 'backfill'` and no actor.

`writeTreeVersion` inserts the event, then the snapshot, in the caller's transaction. It returns `eventSeq` and the DB `created_at` as ISO. It does **not** publish; the caller commits and publishes.

- [ ] **Step 4: Update `moveNode` to write snapshots**

After `loadTreeVersionForUpdate` and the `If-Match` check, call `ensureTreeSnapshot(client, {documentId, treeVersion: currentVersion})` before the no-op early return. Then replace the inline event insert with:

```typescript
const treeVersion = /* version after UPDATE ... RETURNING */;
const event: TreeEvent = {type: 'tree.node.moved', treeVersion, nodeId: input.nodeId, parentId: input.parentId, position: targetPosition, at: new Date().toISOString()};
const snapshot = await buildCurrentTreeSnapshot(client, input.documentId);
const {eventSeq, createdAt} = await writeTreeVersion(client, {documentId: input.documentId, treeVersion, source: 'mutation', actor: input.actor, event, snapshot});
event.at = createdAt;
```

Keep the post-commit bus publish and its best-effort error handling. A no-op move must not write a new `tree_version` or event; it may create the missing baseline snapshot for the current version.

- [ ] **Step 5: Extend the move integration test**

In `move.integration.test.ts`, after a successful move:
- one event exists at the new version;
- snapshots exist at the baseline version (`backfill`) and the new version (`mutation`);
- the new snapshot reflects the moved position.

After a no-op move:
- `tree_version` is unchanged;
- no new event is written;
- any snapshot at the current version is either the pre-existing baseline or the one written by `ensureTreeSnapshot`.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/version-writer.integration.test.ts src/tree/move.integration.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/server/src/tree/version-writer.ts packages/server/src/tree/version-writer.integration.test.ts \
  packages/server/src/tree/move.ts packages/server/src/tree/move.integration.test.ts
git commit -m "feat(tree): snapshot every tree version in the mutation transaction"
```

---

### Task 4: History list, version detail, and summaries

**Files:**
- Create: `packages/server/src/tree/history.ts`
- Create: `packages/server/src/tree/history.test.ts`
- Create: `packages/server/src/tree/history.integration.test.ts`

**Interfaces:**
- Produces:

```typescript
export type TreeHistoryVersion = {
  treeVersion: number;
  source: TreeSnapshotSource;
  actor: Actor | null;
  createdAt: string;
  summary: string;
  eventType: TreeEventType | null;
  nodeId: string | null;
};

export type TreeHistoryPage = {
  versions: TreeHistoryVersion[];
  nextBeforeVersion: number | null;
};

export type TreeVersionDetail = {
  treeVersion: number;
  source: TreeSnapshotSource;
  actor: Actor | null;
  createdAt: string;
  snapshot: TreeSnapshotState;
  diff: TreeDiff;
};

export function summarizeTreeVersion(input: {
  source: TreeSnapshotSource;
  eventType: TreeEventType | null;
  payload: TreeEvent | null;
  snapshot: TreeSnapshotState;
}): string;

export async function listTreeHistory(input: {
  documentId: string;
  limit?: number;
  beforeVersion?: number;
  db?: Queryable;
}): Promise<TreeHistoryPage>;

export async function loadTreeVersionDetail(input: {
  documentId: string;
  version: number;
  db?: Queryable;
}): Promise<TreeVersionDetail | null>;
```

- [ ] **Step 1: Write the failing unit tests**

In `history.test.ts`, assert `summarizeTreeVersion`:
- baseline → `Baseline snapshot`
- restore payload `{restoredFrom: 41}` → `Restored structure from version 41`
- move with node `n1` labelled `Legal` → `Moved “Legal”`
- unknown/missing event → `Changed the tree`

- [ ] **Step 2: Run the unit tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/history.test.ts`

Expected: FAIL because `./history.js` does not exist.

- [ ] **Step 3: Implement the summary function**

Use the target snapshot to find `payload.nodeId` for moved/created/renamed/visibility/ACL events. Fall back to `A section` when the node is absent. Keep the strings in the spec verbatim.

- [ ] **Step 4: Write the failing integration test**

In `history.integration.test.ts`:
- seed a tree, write a baseline snapshot, move a node, then restore by calling `writeTreeVersion` directly with a `tree.restored` event;
- `listTreeHistory({limit: 2})` returns newest first with `source`, actor, summary, and a non-null `nextBeforeVersion`;
- paginating with `beforeVersion` returns the older row and `nextBeforeVersion: null`;
- `loadTreeVersionDetail` returns the exact snapshot and a diff against the current tree (added/removed/moved/renamed);
- an unknown version returns `null`.

- [ ] **Step 5: Implement the history queries**

`listTreeHistory` query:

```sql
SELECT s.tree_version, s.source, s.actor_id, s.actor_name, s.created_at,
       s.snapshot, e.type AS event_type, e.payload
  FROM document_tree_snapshots s
  LEFT JOIN document_tree_events e
    ON e.document_id = s.document_id AND e.tree_version = s.tree_version
 WHERE s.document_id = $1
   AND ($2::bigint IS NULL OR s.tree_version < $2)
 ORDER BY s.tree_version DESC
 LIMIT $3
```

Fetch `limit + 1`, slice to `limit`, and set `nextBeforeVersion` to the last returned version when a row remains. Default `limit` 50; the route clamps to 1–100.

`loadTreeVersionDetail` loads the snapshot row, parses it, loads the current tree rows/version, builds the current snapshot, and returns `diffTreeSnapshots(current, target)`.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/history.test.ts src/tree/history.integration.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/server/src/tree/history.ts packages/server/src/tree/history.test.ts \
  packages/server/src/tree/history.integration.test.ts
git commit -m "feat(tree): read structure history and version diffs"
```

---

### Task 5: Owner restore command

**Files:**
- Create: `packages/server/src/tree/restore.ts`
- Create: `packages/server/src/tree/restore.integration.test.ts`

**Interfaces:**
- Produces:

```typescript
export type RestoreTreeInput = {
  documentId: string;
  version: number;
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
};

export type RestoreTreeResult = {
  treeVersion: number;
  restoredFrom: number;
  noop: boolean;
};

export async function restoreTreeVersion(input: RestoreTreeInput): Promise<RestoreTreeResult>;
```

- [ ] **Step 1: Write the failing integration tests**

Cover:
- **Restore reproduces target structure and labels:** create root/A/B, baseline v1, move B under A (v2), restore v1 → v3. Assert node parent/positions/labels, `tree_version = 3`, one `tree.restored` event with `restoredFrom: 1`, and a `source='restore'` snapshot at v3. Assert v1/v2 rows are unchanged.
- **ACL policy:** before restoring, directly change A's ACL and delete B's node (simulating a detach). Restore v1. Assert A keeps the changed current ACL, B is re-added with `{}`, and the v3 snapshot records those ACLs.
- **Missing content:** detach B, delete B's content document, restore v1 → rejects with `{status: 409, code: 'TreeRestoreMissingContent'}` and `details.missingContentDocumentIds: [contentB]`; assert no node/version changes.
- **Stale base version:** restore with `baseVersion: 1` while current is 2 → `409 TreeVersionConflict`.
- **No-op:** restore the current version → `{noop: true}`, no new event or snapshot.
- **Changed content pointer:** hand-edit the target snapshot JSON so an existing node points at another existing content document → `409 TreeSnapshotInvalid`, no changes.
- **Cross-tree node id:** hand-edit a target node id to a node owned by another tree → `409 TreeSnapshotInvalid`, no changes.
- **Non-owner:** `claims: {role: 'editor'}` → `403 TreeForbidden`.

Use `deleteTreeFixtures` in cleanup.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/restore.integration.test.ts`

Expected: FAIL because `./restore.js` does not exist.

- [ ] **Step 3: Implement the restore transaction**

In order:
1. Assert owner (`403 TreeForbidden`).
2. `BEGIN`; `SELECT tree_version ... FOR UPDATE`; missing tree → `404 TreeNotFound`.
3. `currentVersion !== baseVersion` → `409 TreeVersionConflict` with `details.currentVersion`.
4. `version === currentVersion` → `COMMIT`, return `{treeVersion: currentVersion, restoredFrom: version, noop: true}`.
5. Load the target snapshot; absent → `404 TreeVersionNotFound`.
6. `parseTreeSnapshot` + `validateTreeSnapshot`.
7. Load current rows and build `currentById`.
8. For every target node with an existing id, require `currentById.get(id)!.contentDocumentId === node.contentDocumentId`; otherwise `409 TreeSnapshotInvalid`.
8b. Reject any target node id or content document id already owned by a **different** tree: query `document_nodes` for `id = ANY($targetIds) OR content_document_id = ANY($contentIds)` with `document_id <> $documentId`; a non-empty result is `409 TreeSnapshotInvalid`. This turns a cross-tree/corrupt snapshot into a clean conflict instead of a primary-key 500.
9. Query `SELECT id FROM documents WHERE id = ANY($1::text[])`; compute missing ids; non-empty → `409 TreeRestoreMissingContent` with `details.missingContentDocumentIds`.
10. `DELETE FROM document_nodes WHERE document_id = $1`.
11. Insert `orderSnapshotNodes(target)` with `acl: currentById.has(id) ? currentById.get(id)!.acl : {}`.
12. Increment `tree_version` and read the new value.
13. Write the `tree.restored` event and the `source='restore'` snapshot through `writeTreeVersion`, using the applied nodes (not the historical ACLs).
14. `COMMIT`; publish the bus wake-up best-effort.
15. On any error, `ROLLBACK`.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test -w @lexical-collab/server -- src/tree/restore.integration.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/server/src/tree/restore.ts packages/server/src/tree/restore.integration.test.ts
git commit -m "feat(tree): restore a previous structure as a new version"
```

---

### Task 6: Routes, owner checks, delete guard, and restore delivery

**Files:**
- Modify: `packages/server/src/tree/routes.ts`
- Modify: `packages/server/src/tree/routes.test.ts`
- Create: `packages/server/src/tree/delete-policy.ts`
- Create: `packages/server/src/tree/delete-policy.test.ts`
- Modify: `packages/server/src/api.ts`
- Modify: `packages/server/src/tree/event-hub.ts`
- Modify: `packages/server/src/tree/event-hub.test.ts`
- Modify: `packages/server/src/auth-jwt-mode.test.ts`
- Modify: `packages/server/src/api-auth-http.test.ts`

**Interfaces:**
- Produces routes:
  - `GET /api/documents/:id/access` → `{role: DocumentRole}`
  - `GET /api/documents/:id/tree/history?limit=&beforeVersion=` → `TreeHistoryPage`
  - `GET /api/documents/:id/tree/versions/:version` → `TreeVersionDetail`
  - `POST /api/documents/:id/tree/restore` with `If-Match: "tree-N"` and `{version}` → `RestoreTreeResult`
- Produces:

```typescript
export type DeletePolicyLookup = {
  isTreeContainer(documentId: string): Promise<boolean>;
  isTreeContentDocument(documentId: string): Promise<boolean>;
};

export async function assertDocumentDeleteAllowed(
  documentId: string,
  lookup: DeletePolicyLookup,
): Promise<void>;
```

- [ ] **Step 1: Write the failing route tests**

In `routes.test.ts`, mock `./history.js` and `./restore.js` alongside the existing mocks. Add tests:
- `GET /tree/history` calls `requireDocumentAccess(..., 'owner')` and forwards `limit`/`beforeVersion`.
- `GET /tree/versions/:version` rejects a non-integer version with `400`, returns `404 TreeVersionNotFound` when the detail is `null`, and returns the detail otherwise.
- `POST /tree/restore` requires `If-Match` (`428 TreeVersionRequired`), parses `"tree-43"`, and passes `baseVersion: 43` plus the body version.
- A mocked auth rejection surfaces as `403`.
- `GET /api/documents/:id/access` returns `{role: 'owner'}` in the API app test; add a runtime case to `api-auth-http.test.ts` using the existing `token`/`bearer` helpers, and add the route to `auth-jwt-mode.test.ts`'s expected map as `read`.

- [ ] **Step 2: Write the failing delete-policy tests**

In `delete-policy.test.ts`:
- tree container → `409 TreeContainerDeleteNotSupported`
- tree content → `409 TreeContentInUse`
- neither → resolves
- container is checked before content.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/server -- src/tree/routes.test.ts src/tree/delete-policy.test.ts`

Expected: FAIL because the routes and policy module do not exist.

- [ ] **Step 4: Implement the routes**

Use `requireDocumentAccess(req, documentId, 'owner')` for all three history/restore routes. Reuse `parseTreeVersion` for `If-Match`. Add a `parsePositiveInteger` helper. History defaults `limit` to 50 and rejects values outside 1–100. Restore requires `If-Match`.

Add the access route to `api.ts`:

```typescript
app.get('/api/documents/:id/access', asyncRoute(async (req, res) => {
  const id = requireUuid(pathParam(req, 'id'));
  const claims = await requireDocumentAccess(req, id, 'read');
  res.json({role: claims.role});
}));
```

- [ ] **Step 5: Implement the delete guard and wire it**

`delete-policy.ts` checks `isTreeContainer` first, then `isTreeContentDocument`, throwing the codes above.

In `api.ts`, replace the inline content guard with:

```typescript
await assertDocumentDeleteAllowed(id, {isTreeContainer, isTreeContentDocument});
```

Import `isTreeContainer` from `./tree/tree-db.js`.

- [ ] **Step 6: Apply the non-owner restore event rule in the hub**

After `projectTreeEvent`, add:

```typescript
if (projected.type === 'tree.restored' && subscriber.claims.role !== 'owner') {
  projected = treeChanged(row.treeVersion, row.event.at);
}
```

Add an `event-hub.test.ts` case: a `tree.restored` row reaches an owner subscriber as `tree.restored` and a viewer subscriber as `tree.changed` with no `restoredFrom`.

- [ ] **Step 7: Run the tests to verify they pass**

Run: `npm test -w @lexical-collab/server -- src/tree/routes.test.ts src/tree/delete-policy.test.ts src/tree/event-hub.test.ts src/auth-jwt-mode.test.ts`

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add packages/server/src/tree/routes.ts packages/server/src/tree/routes.test.ts \
  packages/server/src/tree/delete-policy.ts packages/server/src/tree/delete-policy.test.ts \
  packages/server/src/api.ts packages/server/src/tree/event-hub.ts \
  packages/server/src/tree/event-hub.test.ts packages/server/src/auth-jwt-mode.test.ts
git commit -m "feat(tree): expose owner history and restore routes"
```

---

### Task 7: Shared collaboration socket in FlowDoc

**Files:**
- Create: `packages/react/src/collaborationSocket.ts`
- Create: `packages/react/src/collaborationSocket.test.tsx`
- Modify: `packages/react/src/useCollaborationSession.ts`
- Modify: `packages/react/src/CollaborativeEditor.tsx`
- Modify: `packages/react/src/types.ts`
- Modify: `packages/react/src/index.ts`
- Modify: `packages/react/src/useCollaborationSession.test.tsx`

**Interfaces:**
- Produces:

```typescript
export type CollaborationSocket = HocuspocusProviderWebsocket;

export function useCollaborationSocket(url: string): CollaborationSocket | null;

// useCollaborationSession gains an optional final argument:
export function useCollaborationSession(
  documentId: string,
  collabUrl: string,
  token?: string,
  onError?: (error: Error) => void,
  socket?: CollaborationSocket | null,
): {session: CollaborationSession | null; error: Error | null};
```

- `CollaborativeEditorProps` gains `collaborationSocket?: CollaborationSocket`.

- [ ] **Step 1: Write the failing shared-socket test**

In `collaborationSocket.test.tsx`, with `@hocuspocus/provider` mocked:
- `useCollaborationSocket('ws://test')` constructs one `HocuspocusProviderWebsocket` with `autoConnect: false`;
- it calls `connect()` only after the effect (advance timers);
- unmount destroys the socket.

In `useCollaborationSession.test.tsx`, assert that when a socket is passed:
- `HocuspocusProvider` receives `websocketProvider: socket`;
- `provider.attach()` is called;
- the provider's `connect` is not called by the session hook;
- omitting the socket keeps the current URL-based behavior.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w flowdoc -- src/collaborationSocket.test.tsx src/useCollaborationSession.test.tsx`

Expected: FAIL because the socket module and argument do not exist.

- [ ] **Step 3: Implement the hook and session branch**

`useCollaborationSocket` creates the socket in an effect with `autoConnect: false`, stores it in state, and schedules `void socket.connect()` with a zero-delay timer. Render children only after the socket exists, so every provider attaches before the one socket opens. Cleanup clears the timer and destroys the socket.

`useCollaborationSession`:
- when `socket` is provided, construct `new HocuspocusProvider({awareness, document, name: documentId, token, websocketProvider: socket})`, then call `provider.attach()`;
- when it is absent, keep the current URL-based construction;
- never destroy the shared socket on provider unmount.

- [ ] **Step 4: Thread the prop and export the hook**

In `CollaborativeEditorInstance`, pass `props.collaborationSocket` to `useCollaborationSession`. In `index.ts`, export `useCollaborationSocket`, `CollaborationSocketProvider` is not needed; export the type `CollaborationSocket`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npm test -w flowdoc -- src/collaborationSocket.test.tsx src/useCollaborationSession.test.tsx`

Expected: PASS.

- [ ] **Step 6: Typecheck the package**

Run: `npm run typecheck -w flowdoc`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/react/src/collaborationSocket.ts packages/react/src/collaborationSocket.test.tsx \
  packages/react/src/useCollaborationSession.ts packages/react/src/useCollaborationSession.test.tsx \
  packages/react/src/CollaborativeEditor.tsx packages/react/src/types.ts packages/react/src/index.ts
git commit -m "feat(editor): share one collaboration socket across section editors"
```

---

### Task 8: Web API client and tree event stream

**Files:**
- Create: `apps/web/src/tree-events.ts`
- Create: `apps/web/src/tree-events.test.ts`
- Modify: `apps/web/src/api.ts`

**Interfaces:**
- Produces in `api.ts`:

```typescript
export type TreeActor = {id: string; name: string};

export type TreeSnapshotNode = DocumentTreeNode & {
  acl: Record<string, string[]>;
};

export type TreeDiff = {
  added: string[];
  removed: string[];
  moved: string[];
  renamed: string[];
};

export type TreeHistoryVersion = {
  treeVersion: number;
  source: 'mutation' | 'backfill' | 'restore';
  actor: TreeActor | null;
  createdAt: string;
  summary: string;
  eventType: string | null;
  nodeId: string | null;
};

export type TreeHistoryPage = {
  versions: TreeHistoryVersion[];
  nextBeforeVersion: number | null;
};

export type TreeVersionDetail = {
  treeVersion: number;
  source: 'mutation' | 'backfill' | 'restore';
  actor: TreeActor | null;
  createdAt: string;
  snapshot: {schema: 1; rootId: string; nodes: TreeSnapshotNode[]};
  diff: TreeDiff;
};

export function getApiAccessToken(): string | null;
export function apiUrl(path: string): string;
export function getDocumentAccess(id: string): Promise<{role: DocumentRole}>;
export function listTreeHistory(
  id: string,
  options?: {limit?: number; beforeVersion?: number},
): Promise<TreeHistoryPage>;
export function getTreeVersion(id: string, version: number): Promise<TreeVersionDetail>;
export function restoreTreeVersion(
  id: string,
  version: number,
  baseVersion: number,
): Promise<{treeVersion: number; restoredFrom: number; noop: boolean}>;
```

- Produces in `tree-events.ts`:

```typescript
export type TreeEventPayload = {
  type: string;
  treeVersion: number;
  at: string;
  nodeId?: string;
  parentId?: string | null;
  position?: number;
  label?: string;
  restoredFrom?: number;
};

export type TreeStreamMessage =
  | {kind: 'event'; eventSeq: number; documentId: string; treeVersion: number; event: TreeEventPayload}
  | {kind: 'reset'; eventSeq: number; documentId: string; treeVersion: number; snapshot: DocumentTreeSnapshot};

export function decodeTreeStreamFrame(frame: string): TreeStreamMessage | null;
export async function readTreeEventStream(
  response: Response,
  onMessage: (message: TreeStreamMessage) => void,
  signal?: AbortSignal,
): Promise<void>;
export function subscribeTreeEvents(input: {
  documentIds: string[];
  onMessage: (message: TreeStreamMessage) => void;
  signal?: AbortSignal;
}): Promise<void>;
```

- [ ] **Step 1: Write the failing parser tests**

In `tree-events.test.ts`:
- a normal frame with `id` and JSON `data` decodes to `kind: 'event'`;
- a `tree.reset` frame decodes to `kind: 'reset'` with the snapshot;
- a comment/heartbeat frame (`: keep-alive`) returns `null`;
- malformed JSON returns `null`;
- `readTreeEventStream` consumes two frames split across chunks from a `Response` built from a `ReadableStream` and dispatches both in order.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/web -- src/tree-events.test.ts`

Expected: FAIL because `./tree-events.js` does not exist.

- [ ] **Step 3: Implement the parser and stream reader**

Split on `\n\n`, parse `id:`, `event:`, and `data:` lines, join multi-line data with `\n`, and JSON.parse inside a `try/catch`. Ignore unknown event names. `readTreeEventStream` uses `response.body.getReader()` and a `TextDecoder`, keeping a trailing buffer until the stream ends.

`subscribeTreeEvents` loops until the signal aborts:
- build `/api/events?documents=...` and append `afterEventSeq` from the last decoded id;
- send `Authorization: Bearer <getApiAccessToken()>` when a token exists;
- call `readTreeEventStream`;
- on abort, return; on other errors, wait 500 ms (capped at 5 s) and retry with the last id.

- [ ] **Step 4: Add the typed API functions**

`getDocumentAccess` calls `/api/documents/:id/access`. History/version/restore use `encodeURIComponent` and JSON bodies. Restore sets `If-Match: "tree-${baseVersion}"`. Export `apiUrl` and `getApiAccessToken`.

- [ ] **Step 5: Run the tests and typecheck**

Run: `npm test -w @lexical-collab/web -- src/tree-events.test.ts`

Run: `npm run typecheck -w @lexical-collab/web`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/tree-events.ts apps/web/src/tree-events.test.ts apps/web/src/api.ts
git commit -m "feat(web): add tree history client and shared SSE reader"
```

---

### Task 9: Real tree page, redirect, and owner history panel

**Files:**
- Create: `apps/web/src/tree.ts`
- Create: `apps/web/src/tree.test.ts`
- Create: `apps/web/src/pages/TreePage.tsx`
- Create: `apps/web/src/pages/TreeHistoryPanel.tsx`
- Create: `apps/web/src/DocumentRoute.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/pages/TreeSpikePage.tsx` (use the shared `outlineRows`)
- Modify: `apps/web/src/styles.css`

**Interfaces:**
- Produces in `tree.ts`:

```typescript
export type OutlineRow = {node: DocumentTreeNode; depth: number};
export function outlineRows(nodes: DocumentTreeNode[]): OutlineRow[];
export function versionMarks(diff: TreeDiff): {
  added: Set<string>;
  moved: Set<string>;
  renamed: Set<string>;
  removed: Set<string>;
};
```

- `TreePage` renders `/tree/:id`; `DocumentRoute` probes `getDocumentTree(id)` and redirects tree containers from `/doc/:id` to `/tree/:id`.

- [ ] **Step 1: Write the failing helper tests**

In `tree.test.ts`:
- `outlineRows` is pre-order, sorts siblings by position, and preserves depth;
- `versionMarks` turns a diff into the four sets.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npm test -w @lexical-collab/web -- src/tree.test.ts`

Expected: FAIL because `./tree.js` does not exist.

- [ ] **Step 3: Implement the helpers and move the spike's outline logic**

Move `outlineRows` out of `TreeSpikePage.tsx` into `tree.ts` and import it there. `versionMarks` simply wraps the diff arrays in sets.

- [ ] **Step 4: Implement `DocumentRoute` and routing**

`DocumentRoute`:
- read `id` from `useParams`;
- call `getDocumentTree(id)`; `200` → `<Navigate to={`/tree/${id}`} replace />`; any error → `<DocumentPage />`;
- show a small loading state while probing.

In `App.tsx`, mount `/tree/:id` → `TreePage` and `/doc/:id` → `DocumentRoute`.

- [ ] **Step 5: Implement the tree page**

`TreePage`:
- load auth config; in dev mode mint a tree token with `createDevToken(treeId, 'owner', user.name)` and call `setApiAccessToken`;
- load `getDocumentAccess(treeId)` and `getDocumentTree(treeId)`;
- for each visible section, mint a dev token for its `contentDocumentId` using the caller's role; re-run this whenever the snapshot changes so newly visible or restored sections get tokens;
- call `useCollaborationSocket(collabUrl)`; render sections only after the socket exists;
- subscribe with `subscribeTreeEvents({documentIds: [treeId], onMessage, signal})` and abort the signal on unmount; on `reset` set the snapshot, on `event` refetch the tree; a refetch replaces the visible node list, so React unmounts editors for nodes that became hidden and mounts editors for nodes that became visible;
- render the filtered outline and one `CollaborativeEditor` per visible node with `collaborationSocket={socket}` and `readOnly={role === 'viewer'}`;
- show the history button only when `role === 'owner'`;
- refetch the tree after a restore.

`TreeHistoryPanel`:
- fetch `listTreeHistory` when opened;
- list versions newest first with actor, relative time, summary, and source;
- select a version → `getTreeVersion`;
- preview the target outline with `outlineRows(detail.snapshot.nodes)`, mark added/moved/renamed nodes, and list removed labels from the current snapshot;
- each preview node links to `/doc/<contentDocumentId>` labelled “Open current content”, because history serves structure only;
- banner: “Showing structure from version N. Content and permissions are current.”;
- restore confirmation text exactly as the spec;
- call `restoreTreeVersion(treeId, version, currentVersion)`; on `409 TreeVersionConflict` show “The tree changed; refresh and try again.”; on `409 TreeRestoreMissingContent` show the missing content document ids;
- refresh the list and call `onRestored` after success.

- [ ] **Step 6: Add styles**

Reuse the existing `.tree-spike-*` layout classes where they fit. Add `.tree-history-*` classes for the panel, version rows, diff markers, banner, and restore button in `apps/web/src/styles.css`.

- [ ] **Step 7: Run the tests, typecheck, and build**

Run: `npm test -w @lexical-collab/web -- src/tree.test.ts src/tree-events.test.ts`

Run: `npm run typecheck -w @lexical-collab/web`

Run: `npm run build -w @lexical-collab/web`

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add apps/web/src/tree.ts apps/web/src/tree.test.ts \
  apps/web/src/pages/TreePage.tsx apps/web/src/pages/TreeHistoryPanel.tsx \
  apps/web/src/DocumentRoute.tsx apps/web/src/App.tsx \
  apps/web/src/pages/TreeSpikePage.tsx apps/web/src/styles.css
git commit -m "feat(web): add the real tree page with owner history and restore"
```

---

### Task 10: End-to-end proof, API docs, and full verification

**Files:**
- Modify: `scripts/tree-multi-instance-e2e.mjs`
- Modify: `docs/API.md`

**Interfaces:**
- Consumes every Phase 1a endpoint and event.

- [ ] **Step 1: Extend the multi-instance proof**

In `scripts/tree-multi-instance-e2e.mjs`, after the existing move checks:
- `GET /api/documents/<treeA>/tree/history` on a different instance with the owner token; assert the baseline and move versions are present, newest first.
- `GET /api/documents/<treeA>/tree/versions/<baseline>`; assert the returned snapshot matches the seeded tree and the diff is current → target.
- `POST /api/documents/<treeA>/tree/restore` with the current `If-Match` and the baseline version; assert `200`, then `GET /tree` on a third instance and assert the structure is back.
- Assert the open owner SSE subscription receives `tree.restored`; assert the viewer subscription receives `tree.changed` and never the `restoredFrom` payload.
- Keep the existing move/catch-up checks.

- [ ] **Step 2: Update the API table**

Add to `docs/API.md` under Documents:

```markdown
| GET | `/api/documents/:id/access` | – | `{ role: DocumentRole }` |
| GET | `/api/documents/:id/tree/history?limit=50&beforeVersion=42` | – | `{ versions, nextBeforeVersion }` |
| GET | `/api/documents/:id/tree/versions/:version` | – | `{ treeVersion, source, actor, createdAt, snapshot, diff }` |
| POST | `/api/documents/:id/tree/restore` | `{ version: number }` + `If-Match: "tree-N"` | `{ treeVersion, restoredFrom, noop }` |
```

State that history/restore are owner-only, restore is append-only, ACLs are not restored, and deleting a tree container returns `409 TreeContainerDeleteNotSupported`.

- [ ] **Step 3: Run the full verification**

Run, in order:

```bash
DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm run db:migrate
TEST_DATABASE_URL=postgres://lexical:lexical@127.0.0.1:5435/flowdoc_tree_test npm test
npm run typecheck
npm run docs:html:check
npm run build
```

Expected: all green.

- [ ] **Step 4: Run the multi-instance proof**

Run: `node scripts/tree-multi-instance-e2e.mjs`

Expected: all checks pass, including history, restore, owner `tree.restored`, and viewer `tree.changed`.

- [ ] **Step 5: Commit**

```bash
git add scripts/tree-multi-instance-e2e.mjs docs/API.md
git commit -m "test(tree): prove cross-instance history and restore"
```

---

## Manual smoke check

After the automated suite, seed a tree (the multi-instance harness or a direct SQL seed), open `/tree/<id>` as the dev owner, and confirm:

- the outline and section editors render through one socket;
- the history panel lists the baseline and any move;
- selecting a version shows the read-only outline and diff marks;
- restore changes the current outline, adds a new history row, and does not reload section content;
- switching the dev token to a viewer removes the history entry point.
