// Real-Postgres coverage for owner-only restore: atomic structure replacement,
// applied ACLs, immutable history, and validation before any destructive write.
//
// Gating: the suite only runs with TEST_DATABASE_URL set; CI applies the
// migrations first.

// Must stay the first import: it configures the environment before env.ts and
// the shared pool load.
import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import {MemoryTreeEventBus, type TreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';
import {restoreTreeVersion} from './restore.js';
import type {TreeSnapshotState} from './snapshot.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {createTree, insertNode, loadTreeRows, loadTreeVersion} from './tree-db.js';
import type {NodeAcl, TreeClaims, TreeEvent} from './types.js';
import {ensureTreeSnapshot} from './version-writer.js';

const actor: Actor = {id: 'tree-restore-actor', name: 'Tree Restore Tester'};
const OWNER = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const ACL: NodeAcl = {owner: ['read', 'edit', 'manage_tree']};

type MovedTree = {
  documentId: string;
  contentRoot: string;
  contentA: string;
  contentB: string;
  rootId: string;
  aId: string;
  bId: string;
  documentIds: string[];
};

async function insertDocument(id: string, title: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, $3)`,
    [id, `tree-restore/${id}`, title],
  );
}

async function prepareMoveFixture(documentId: string, rootId: string): Promise<void> {
  const {defaultTree} = await ensureBuiltInTreeTemplates();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE document_nodes
          SET content = '{"kind":"document","template":null}'::jsonb,
              section_type_key = 'document',
              placement_key = CASE WHEN id = $2 THEN 'root' ELSE NULL END
        WHERE document_id = $1`,
      [documentId, rootId],
    );
    await client.query(
      `UPDATE document_trees
          SET template_id = $2, template_version = $3, template_manifest_hash = $4,
              migration_state = 'complete'
        WHERE document_id = $1`,
      [documentId, defaultTree.templateId, defaultTree.version, defaultTree.manifestHash],
    );
    await client.query(
      `INSERT INTO document_tree_content (content_document_id, tree_document_id)
       SELECT content_document_id, document_id
         FROM document_nodes
        WHERE document_id = $1 AND content_document_id IS NOT NULL
       ON CONFLICT DO NOTHING`,
      [documentId],
    );
    await ensureTreeSnapshot(client, {documentId, treeVersion: 1});
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function withMovedTree(
  run: (fixture: MovedTree) => Promise<void>,
): Promise<void> {
  const fixture: MovedTree = {
    documentId: randomUUID(),
    contentRoot: randomUUID(),
    contentA: randomUUID(),
    contentB: randomUUID(),
    rootId: randomUUID(),
    aId: randomUUID(),
    bId: randomUUID(),
    documentIds: [],
  };
  fixture.documentIds = [
    fixture.documentId,
    fixture.contentRoot,
    fixture.contentA,
    fixture.contentB,
  ];

  try {
    for (const [id, title] of [
      [fixture.documentId, 'Tree restore agreement'],
      [fixture.contentRoot, 'Root content'],
      [fixture.contentA, 'A content'],
      [fixture.contentB, 'B content'],
    ] as const) {
      await insertDocument(id, title);
    }

    await createTree({
      documentId: fixture.documentId,
      root: {
        id: fixture.rootId,
        label: 'Agreement',
        contentDocumentId: fixture.contentRoot,
        acl: ACL,
      },
    });
    await insertNode({
      id: fixture.aId,
      documentId: fixture.documentId,
      parentId: fixture.rootId,
      position: 0,
      label: 'A',
      contentDocumentId: fixture.contentA,
      acl: ACL,
    });
    await insertNode({
      id: fixture.bId,
      documentId: fixture.documentId,
      parentId: fixture.rootId,
      position: 1,
      label: 'B',
      contentDocumentId: fixture.contentB,
      acl: ACL,
    });

    // v1 is root(A, B); v2 is root(A(B)). The move writer records both.
    await prepareMoveFixture(fixture.documentId, fixture.rootId);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    try {
      await moveNode({
        documentId: fixture.documentId,
        nodeId: fixture.bId,
        parentId: fixture.aId,
        position: 0,
        baseVersion: 1,
        actor,
        claims: OWNER,
        bus,
      });
    } finally {
      await bus.stop();
    }

    await run(fixture);
  } finally {
    await deleteTreeFixtures(fixture.documentIds);
  }
}

function restore(
  fixture: MovedTree,
  options: {
    version?: number;
    baseVersion?: number;
    claims?: TreeClaims;
    bus?: TreeEventBus;
  } = {},
): ReturnType<typeof restoreTreeVersion> {
  return restoreTreeVersion({
    documentId: fixture.documentId,
    version: options.version ?? 1,
    baseVersion: options.baseVersion ?? 2,
    actor,
    claims: options.claims ?? OWNER,
    bus: options.bus ?? new MemoryTreeEventBus(),
  });
}

async function captureState(documentId: string) {
  const [nodes, tree, snapshots, events] = await Promise.all([
    pool.query(
      `SELECT id, parent_id, position, label, content_document_id, acl
         FROM document_nodes
        WHERE document_id = $1
        ORDER BY id`,
      [documentId],
    ),
    pool.query<{tree_version: string | number}>(
      `SELECT tree_version FROM document_trees WHERE document_id = $1`,
      [documentId],
    ),
    pool.query(
      `SELECT tree_version, source, actor_id, actor_name, created_at, snapshot
         FROM document_tree_snapshots
        WHERE document_id = $1
        ORDER BY tree_version`,
      [documentId],
    ),
    pool.query(
      `SELECT event_seq, tree_version, type, node_id, parent_id, position,
              payload, actor_id, actor_name, created_at
         FROM document_tree_events
        WHERE document_id = $1
        ORDER BY event_seq`,
      [documentId],
    ),
  ]);
  return {
    nodes: nodes.rows,
    treeVersion: Number(tree.rows[0]!.tree_version),
    snapshots: snapshots.rows,
    events: events.rows,
  };
}

describe.skipIf(!TEST_DATABASE_URL)('tree restore', () => {
  beforeAll(async () => {
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name
          FROM information_schema.columns
         WHERE table_schema = current_schema()
           AND table_name = 'document_tree_snapshots'
           AND column_name = 'source'`,
    );
    expect(
      columns.rows.map((row) => row.column_name),
      'TEST_DATABASE_URL is set but migration 0015 is not applied; run DATABASE_URL="$TEST_DATABASE_URL" npm run db:migrate first',
    ).toEqual(['source']);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('rejects an activity-expired snapshot before any restore writes', async () => {
    await withMovedTree(async (fixture) => {
      const before = await captureState(fixture.documentId);
      await pool.query("UPDATE document_tree_snapshots SET created_at=now()-interval '366 days' WHERE document_id=$1 AND tree_version=1", [fixture.documentId]);
      await expect(restore(fixture)).rejects.toMatchObject({status: 409, code: 'TreeHistoryExpired'});
      await pool.query('UPDATE document_tree_snapshots SET created_at=$2 WHERE document_id=$1 AND tree_version=1', [fixture.documentId,before.snapshots[0]!.created_at]);
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('restores the target structure as an appended version without rewriting history', async () => {
    const {defaultTree: defaultTreePin} = await ensureBuiltInTreeTemplates();
    await withMovedTree(async (fixture) => {
      const historyBefore = await pool.query(
        `SELECT tree_version, source, actor_id, actor_name, created_at, snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version <= 2
          ORDER BY tree_version`,
        [fixture.documentId],
      );
      const eventsBefore = await pool.query(
        `SELECT event_seq, tree_version, type, payload, actor_id, actor_name, created_at
           FROM document_tree_events
          WHERE document_id = $1
          ORDER BY event_seq`,
        [fixture.documentId],
      );
      await pool.query(
        `UPDATE document_nodes
            SET label = CASE id
                          WHEN $2 THEN 'Current agreement'
                          WHEN $3 THEN 'Current A'
                          ELSE 'Current B'
                        END,
                updated_at = now()
          WHERE document_id = $1`,
        [fixture.documentId, fixture.rootId, fixture.aId],
      );

      const bus = new MemoryTreeEventBus();
      await bus.start();
      const wake = vi.fn();
      bus.subscribe(wake);
      const result = await restore(fixture, {bus});
      await bus.stop();

      expect(result).toEqual({treeVersion: 3, restoredFrom: 1, noop: false});
      expect(await loadTreeVersion(fixture.documentId)).toBe(3);
      const rows = await loadTreeRows(fixture.documentId);
      expect(rows).toHaveLength(3);
      expect(rows.find((row) => row.id === fixture.rootId)).toMatchObject({
        parentId: null,
        position: 0,
        label: 'Agreement',
        contentDocumentId: fixture.contentRoot,
      });
      expect(rows.find((row) => row.id === fixture.aId)).toMatchObject({
        parentId: fixture.rootId,
        position: 0,
        label: 'A',
        contentDocumentId: fixture.contentA,
      });
      expect(rows.find((row) => row.id === fixture.bId)).toMatchObject({
        parentId: fixture.rootId,
        position: 1,
        label: 'B',
        contentDocumentId: fixture.contentB,
      });

      const restored = await pool.query<{
        tree_version: string | number;
        source: string;
        snapshot: TreeSnapshotState;
      }>(
        `SELECT tree_version, source, snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version = 3`,
        [fixture.documentId],
      );
      expect(restored.rows).toHaveLength(1);
      expect(restored.rows[0]).toMatchObject({tree_version: '3', source: 'restore'});
      expect(restored.rows[0]!.snapshot).toMatchObject({
        schema: 2,
        source: 'restore',
        policySource: 'pinned-template',
        rootId: fixture.rootId,
        template: {id: defaultTreePin.templateId, version: defaultTreePin.version, manifestHash: defaultTreePin.manifestHash},
      });
      expect(restored.rows[0]!.snapshot.nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({id: fixture.rootId, parentId: null, position: 0, label: 'Agreement', contentDocumentId: fixture.contentRoot, authoring: expect.any(Object)}),
        expect.objectContaining({id: fixture.aId, parentId: fixture.rootId, position: 0, label: 'A', contentDocumentId: fixture.contentA}),
        expect.objectContaining({id: fixture.bId, parentId: fixture.rootId, position: 1, label: 'B', contentDocumentId: fixture.contentB}),
      ]));

      const restoredEvents = await pool.query<{
        event_seq: string | number;
        tree_version: string | number;
        type: string;
        payload: TreeEvent;
      }>(
        `SELECT event_seq, tree_version, type, payload
           FROM document_tree_events
          WHERE document_id = $1 AND tree_version = 3`,
        [fixture.documentId],
      );
      expect(restoredEvents.rows).toHaveLength(1);
      expect(restoredEvents.rows[0]).toMatchObject({
        tree_version: '3',
        type: 'tree.restored',
        payload: {type: 'tree.restored', treeVersion: 3, restoredFrom: 1},
      });
      expect(wake).toHaveBeenCalledWith({
        documentId: fixture.documentId,
        eventSeq: Number(restoredEvents.rows[0]!.event_seq),
        treeVersion: 3,
      });

      const historyAfter = await pool.query(
        `SELECT tree_version, source, actor_id, actor_name, created_at, snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version <= 2
          ORDER BY tree_version`,
        [fixture.documentId],
      );
      expect(historyAfter.rows).toEqual(historyBefore.rows);
      const eventsAfter = await pool.query(
        `SELECT event_seq, tree_version, type, payload, actor_id, actor_name, created_at
           FROM document_tree_events
          WHERE document_id = $1 AND tree_version <= 2
          ORDER BY event_seq`,
        [fixture.documentId],
      );
      expect(eventsAfter.rows).toEqual(eventsBefore.rows);
    });
  });

  it('ignores stored ACL exceptions and derives current ACLs for surviving and re-added nodes', async () => {
    await withMovedTree(async (fixture) => {
      const currentAcl: NodeAcl = {
        editor: ['read', 'review'],
        reviewer: ['comment'],
      };
      await pool.query(
        `UPDATE document_nodes SET acl = $2::jsonb WHERE id = $1`,
        [fixture.aId, JSON.stringify(currentAcl)],
      );
      await pool.query(`DELETE FROM document_nodes WHERE id = $1`, [fixture.bId]);

      expect(await restore(fixture)).toEqual({
        treeVersion: 3,
        restoredFrom: 1,
        noop: false,
      });

      const rows = await loadTreeRows(fixture.documentId);
      const derivedRootAcl = rows.find((row) => row.id === fixture.rootId)!.acl;
      expect(rows.find((row) => row.id === fixture.aId)?.acl).toEqual(derivedRootAcl);
      expect(rows.find((row) => row.id === fixture.bId)?.acl).toEqual(derivedRootAcl);
      expect(derivedRootAcl).not.toEqual(currentAcl);
      expect(derivedRootAcl).not.toEqual({});
      const snapshot = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version = 3`,
        [fixture.documentId],
      );
      expect(
        snapshot.rows[0]!.snapshot.nodes.find((node) => node.id === fixture.aId),
      ).toMatchObject({acl: derivedRootAcl, label: 'A'});
      expect(
        snapshot.rows[0]!.snapshot.nodes.find((node) => node.id === fixture.bId),
      ).toMatchObject({acl: derivedRootAcl, label: 'B'});
    });
  });

  it('rejects missing target content before changing nodes or history', async () => {
    await withMovedTree(async (fixture) => {
      await pool.query(`DELETE FROM document_nodes WHERE id = $1`, [fixture.bId]);
      // Simulate a legacy target whose content is absent before retained
      // markers were introduced; production removal never deletes this marker.
      await pool.query(
        `DELETE FROM document_tree_content WHERE content_document_id = $1`,
        [fixture.contentB],
      );
      await pool.query(`DELETE FROM documents WHERE id = $1`, [fixture.contentB]);
      const before = await captureState(fixture.documentId);

      await expect(restore(fixture)).rejects.toMatchObject({
        status: 409,
        code: 'TreeRestoreMissingContent',
        details: {missingContentDocumentIds: [fixture.contentB]},
      });
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects otherwise-existing content that is not retained by this tree', async () => {
    await withMovedTree(async (fixture) => {
      await pool.query(`DELETE FROM document_nodes WHERE id = $1`, [fixture.bId]);
      await pool.query(`DELETE FROM document_tree_content WHERE content_document_id = $1`, [fixture.contentB]);
      const before = await captureState(fixture.documentId);
      await expect(restore(fixture)).rejects.toMatchObject({status: 409, code: 'TreeRestorePolicyConflict'});
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects a stale base version without changing the tree', async () => {
    await withMovedTree(async (fixture) => {
      const before = await captureState(fixture.documentId);

      await expect(restore(fixture, {baseVersion: 1})).rejects.toMatchObject({
        status: 409,
        code: 'TreeVersionConflict',
        details: {currentVersion: 2},
      });
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('returns a no-op for the current version without appending history', async () => {
    await withMovedTree(async (fixture) => {
      const before = await captureState(fixture.documentId);

      await expect(restore(fixture, {version: 2})).resolves.toEqual({
        treeVersion: 2,
        restoredFrom: 2,
        noop: true,
      });
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects changed content pointers in the target snapshot', async () => {
    await withMovedTree(async (fixture) => {
      const target = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const edited = structuredClone(target.rows[0]!.snapshot);
      for (const node of edited.nodes) {
        if (node.id === fixture.aId) node.contentDocumentId = fixture.contentB;
        if (node.id === fixture.bId) node.contentDocumentId = fixture.contentA;
      }
      await pool.query(
        `UPDATE document_tree_snapshots
            SET snapshot = $3::jsonb
          WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(edited)],
      );
      const before = await captureState(fixture.documentId);

      await expect(restore(fixture)).rejects.toMatchObject({
        status: 409,
        code: 'TreeRestoreContentBondConflict',
      });
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it.each([
    'nested-id',
    'nested-version',
    'nested-manifestHash',
    'nested-null',
    'host-kind-and-null-pointer',
  ] as const)('rejects surviving %s bond changes atomically', async (change) => {
    await withMovedTree(async (fixture) => {
      if (change === 'nested-null') {
        await pool.query(
          `UPDATE document_nodes SET content = $3::jsonb WHERE document_id = $1 AND id = $2`,
          [fixture.documentId, fixture.aId, JSON.stringify({kind: 'document', template: {id: 'acme/nested', version: '1.0.0', manifestHash: 'sha256:current'}})],
        );
      }
      const recorded = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const target = structuredClone(recorded.rows[0]!.snapshot);
      const node = target.nodes.find((entry) => entry.id === fixture.aId)!;
      if (change === 'nested-null') {
        node.content = {kind: 'document', template: null};
      } else if (change === 'host-kind-and-null-pointer') {
        node.contentDocumentId = null;
        node.content = {kind: 'host', hostType: 'tasks', hostConfig: {view: 'calendar'}};
      } else {
        node.content = {
          kind: 'document',
          template: {
            id: change === 'nested-id' ? 'acme/other' : 'acme/nested',
            version: change === 'nested-version' ? '2.0.0' : '1.0.0',
            manifestHash: change === 'nested-manifestHash' ? 'sha256:other' : 'sha256:changed',
          },
        };
      }
      await pool.query(
        `UPDATE document_tree_snapshots SET snapshot = $3::jsonb WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(target)],
      );
      const before = await captureState(fixture.documentId);
      await expect(restore(fixture)).rejects.toMatchObject({status: 409, code: 'TreeRestoreContentBondConflict'});
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects a target node id owned by another tree', async () => {
    await withMovedTree(async (fixture) => {
      const otherDocumentId = randomUUID();
      const otherContentRoot = randomUUID();
      const otherRootId = randomUUID();
      fixture.documentIds.push(otherDocumentId, otherContentRoot);
      await insertDocument(otherDocumentId, 'Other tree');
      await insertDocument(otherContentRoot, 'Other root content');
      await createTree({
        documentId: otherDocumentId,
        root: {
          id: otherRootId,
          label: 'Other root',
          contentDocumentId: otherContentRoot,
          acl: ACL,
        },
      });
      const target = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot
           FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const edited = structuredClone(target.rows[0]!.snapshot);
      const movedNode = edited.nodes.find((node) => node.id === fixture.bId)!;
      movedNode.id = otherRootId;
      await pool.query(
        `UPDATE document_tree_snapshots
            SET snapshot = $3::jsonb
          WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(edited)],
      );
      const before = await captureState(fixture.documentId);

      await expect(restore(fixture)).rejects.toMatchObject({
        status: 409,
        code: 'TreeSnapshotInvalid',
      });
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects host nodes absent from the current pin without fabricated documents', async () => {
    await withMovedTree(async (fixture) => {
      const hostId = randomUUID();
      const hostBond = {
        kind: 'host' as const,
        hostType: 'tasks',
        hostConfig: {view: 'board'},
      };
      await pool.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, kind, label, content_document_id,
           content, placement_key, section_type_key, acl)
         VALUES ($1, $2, $3, 1, 'section', 'Work', NULL, $4::jsonb, 'work', 'work', '{}')`,
        [hostId, fixture.documentId, fixture.aId, JSON.stringify(hostBond)],
      );
      const recorded = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const target = recorded.rows[0]!.snapshot;
      target.nodes.push({
        id: hostId,
        parentId: fixture.rootId,
        position: 2,
        kind: 'section',
        label: 'Work',
        contentDocumentId: null,
        content: hostBond,
        placementKey: 'work',
        sectionTypeKey: 'work',
        authoring: {
          presence: 'optional', removal: 'subtree', addChildren: 'none', minChildren: 0,
          maxChildren: null, renamable: true, movable: {reorder: true, reparent: true},
        },
        acl: {},
      });
      await pool.query(
        `UPDATE document_tree_snapshots SET snapshot = $3::jsonb
          WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(target)],
      );

      const beforeRejectedHost = await captureState(fixture.documentId);
      await expect(restore(fixture)).rejects.toMatchObject({
        status: 409, code: 'TreeRestorePolicyConflict',
      });
      expect(await captureState(fixture.documentId)).toEqual(beforeRejectedHost);

      const rows = await loadTreeRows(fixture.documentId);
      const host = rows.find((row) => row.id === hostId);
      expect(host).toMatchObject({
        contentDocumentId: null,
        content: hostBond,
        placementKey: 'work',
        sectionTypeKey: 'work',
      });
      expect(rows.filter((row) => row.contentDocumentId !== null).map((row) => row.contentDocumentId).sort()).toEqual([
        fixture.contentA, fixture.contentB, fixture.contentRoot,
      ].sort());
      expect(rows.some((row) => row.contentDocumentId === 'null')).toBe(false);
      const fabricated = await pool.query(
        `SELECT id FROM documents
          WHERE id = $1 OR key LIKE $2`,
        [hostId, `.flowdoc-tree/${fixture.documentId}/%`],
      );
      expect(fabricated.rows).toEqual([]);

      // An unrepresentable null-content target fails at restore validation,
      // not as a raw DB constraint error and never by inventing a document.
      const invalidTarget = structuredClone(target);
      const invalidHost = invalidTarget.nodes.find((node) => node.id === hostId)!;
      delete invalidHost.content;
      await pool.query(
        `UPDATE document_tree_snapshots SET snapshot = $3::jsonb
          WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(invalidTarget)],
      );
      const beforeUnrepresentable = await captureState(fixture.documentId);
      await expect(restore(fixture, {baseVersion: 2})).rejects.toMatchObject({
        status: 409, code: 'TreeSnapshotInvalid',
      });
      expect(await loadTreeVersion(fixture.documentId)).toBe(2);
      expect((await loadTreeRows(fixture.documentId)).find((row) => row.id === hostId)).toMatchObject({
        contentDocumentId: null, content: hostBond,
      });
      expect(await captureState(fixture.documentId)).toEqual(beforeUnrepresentable);

      // `kind` alone is not a host descriptor: hostType and a hostConfig object
      // are required before this can be restored into readable storage.
      invalidHost.content = {kind: 'host'} as never;
      await pool.query(
        `UPDATE document_tree_snapshots SET snapshot = $3::jsonb
          WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(invalidTarget)],
      );
      const beforeMalformedHost = await captureState(fixture.documentId);
      await expect(restore(fixture, {baseVersion: 2})).rejects.toMatchObject({
        status: 409, code: 'TreeSnapshotInvalid',
      });
      expect(await captureState(fixture.documentId)).toEqual(beforeMalformedHost);
    });
  });

  it('rejects malformed document descriptors before any restore mutation', async () => {
    await withMovedTree(async (fixture) => {
      const recorded = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot FROM document_tree_snapshots
          WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const target = recorded.rows[0]!.snapshot;
      const root = target.nodes.find((node) => node.id === fixture.rootId)!;
      root.content = {
        kind: 'document', template: {id: 'acme/nested'},
      } as never;
      await pool.query(
        `UPDATE document_tree_snapshots SET snapshot = $3::jsonb
          WHERE document_id = $1 AND tree_version = $2`,
        [fixture.documentId, 1, JSON.stringify(target)],
      );
      const before = await captureState(fixture.documentId);

      await expect(restore(fixture)).rejects.toMatchObject({
        status: 409, code: 'TreeSnapshotInvalid',
      });
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects a schema-1 target without replaying legacy provenance', async () => {
    await withMovedTree(async (fixture) => {
      const recorded = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const current = recorded.rows[0]!.snapshot;
      const legacy = {
        schema: 1, rootId: current.rootId,
        nodes: current.nodes.map((node) => ({
          id: node.id, parentId: node.parentId, position: node.position, kind: node.kind,
          label: node.label, contentDocumentId: node.contentDocumentId, acl: node.acl,
        })),
      };
      await pool.query(`UPDATE document_tree_snapshots SET snapshot = $3::jsonb WHERE document_id = $1 AND tree_version = $2`, [fixture.documentId, 1, JSON.stringify(legacy)]);
      const before = await captureState(fixture.documentId);
      await expect(restore(fixture)).rejects.toMatchObject({status: 409, code: 'TreeRestoreProvenanceRequired'});
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('ignores hostile historical pins and ACLs and records the current policy', async () => {
    await withMovedTree(async (fixture) => {
      const recorded = await pool.query<{snapshot: TreeSnapshotState}>(
        `SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1 AND tree_version = 1`,
        [fixture.documentId],
      );
      const target = structuredClone(recorded.rows[0]!.snapshot);
      if (target.schema === 2) {
        target.template = {id: 'hostile/old-pin', version: '0.0.1', manifestHash: 'sha256:hostile'};
        for (const node of target.nodes) node.acl = {intruder: ['read', 'manage_tree']};
      }
      await pool.query(`UPDATE document_tree_snapshots SET snapshot = $3::jsonb WHERE document_id = $1 AND tree_version = $2`, [fixture.documentId, 1, JSON.stringify(target)]);
      await restore(fixture);
      const rows = await loadTreeRows(fixture.documentId);
      expect(rows.every((row) => row.acl.intruder === undefined)).toBe(true);
      const applied = await pool.query<{snapshot: TreeSnapshotState}>(`SELECT snapshot FROM document_tree_snapshots WHERE document_id = $1 AND tree_version = 3`, [fixture.documentId]);
      expect(JSON.stringify(applied.rows[0]!.snapshot)).not.toContain('hostile');
      expect(JSON.stringify(applied.rows[0]!.snapshot)).not.toContain('intruder');
    });
  });

  it('rejects injected erased content before any delete', async () => {
    await withMovedTree(async (fixture) => {
      const before = await captureState(fixture.documentId);
      await expect(restoreTreeVersion({
        documentId: fixture.documentId, version: 1, baseVersion: 2, actor, claims: OWNER,
        bus: new MemoryTreeEventBus(),
        isContentErased: async (contentDocumentId) => contentDocumentId === fixture.contentB,
      })).rejects.toMatchObject({status: 409, code: 'TreeRestoreContentErased', details: {erasedContentCount: 1}});
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });

  it('rejects non-owners before reading or changing the tree', async () => {
    await withMovedTree(async (fixture) => {
      const before = await captureState(fixture.documentId);

      await expect(
        restore(fixture, {claims: {role: 'editor'}}),
      ).rejects.toMatchObject({status: 403, code: 'TreeForbidden'});
      expect(await captureState(fixture.documentId)).toEqual(before);
    });
  });
});
