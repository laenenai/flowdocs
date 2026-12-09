import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import type {TemplateRecord} from '../templates/types.js';
import {addTreeNode, type AuthoringInput} from './authoring.js';
import {MemoryTreeEventBus, type TreeNotification} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {moveNode} from './move.js';

const owner = {id: 'move-owner', name: 'Move Owner'};
const actor: Actor = {id: 'move-actor', name: 'Move Actor'};
const claims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const treeIds: string[] = [];
let records: Awaited<ReturnType<typeof ensureBuiltInTreeTemplates>>;

beforeAll(async () => {
  records = await ensureBuiltInTreeTemplates();
});

afterAll(async () => {
  const content = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = ANY($1::text[]) AND content_document_id IS NOT NULL`,
    [treeIds],
  );
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
  const ids = [...treeIds, ...content.rows.map((row) => row.content_document_id)];
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [ids]);
  await pool.end();
});

function input(documentId: string, baseVersion: number, bus: MemoryTreeEventBus): AuthoringInput {
  return {documentId, baseVersion, actor, claims, bus};
}

async function tree(template: TemplateRecord, bus: MemoryTreeEventBus) {
  const documentId = randomUUID();
  treeIds.push(documentId);
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-move/${documentId}`,
    title: 'Move tree',
    owner,
    actor,
    template,
    bus,
  });
  return {documentId, rootId: created.rootId};
}

describe.skipIf(!TEST_DATABASE_URL)('tree move', () => {
  it('reorders siblings, writes a snapshot, and publishes the wake-up', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId, rootId} = await tree(records.defaultTree, bus);
    const first = await addTreeNode({
      ...input(documentId, 1, bus),
      parentId: rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 0,
    });
    const second = await addTreeNode({
      ...input(documentId, 2, bus),
      parentId: rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 0,
    });

    const notifications: TreeNotification[] = [];
    const unsubscribe = bus.subscribe((notification) => notifications.push(notification));
    const moved = await moveNode({
      ...input(documentId, 3, bus),
      nodeId: first.node.id,
      parentId: rootId,
      position: 0,
    });
    unsubscribe();
    await bus.stop();

    expect(moved.treeVersion).toBe(4);
    expect(moved.node.position).toBe(0);
    expect(moved.from).toEqual({parentId: rootId, position: 1});
    expect(notifications).toEqual([{
      documentId,
      eventSeq: moved.eventSeq,
      treeVersion: 4,
    }]);
    const rows = await pool.query<{id: string; position: number}>(
      `SELECT id, position FROM document_nodes
        WHERE document_id = $1 AND parent_id = $2 ORDER BY position`,
      [documentId, rootId],
    );
    const firstRow = rows.rows.find((row) => row.id === first.node.id)!;
    const secondRow = rows.rows.find((row) => row.id === second.node.id)!;
    expect(firstRow.position).toBe(0);
    expect(secondRow.position).toBeGreaterThan(firstRow.position);
    const snapshot = await pool.query<{snapshot: {nodes: Array<{id: string; position: number}>}}>(
      `SELECT snapshot FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = 4`,
      [documentId],
    );
    expect(snapshot.rows[0]?.snapshot.nodes.find((node) => node.id === first.node.id)?.position).toBe(0);
  });

  it('rejects a stale base version before mutating', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId, rootId} = await tree(records.blankTree, bus);
    const added = await addTreeNode({
      ...input(documentId, 1, bus),
      parentId: rootId,
      sectionTypeKey: 'section',
      placementKey: null,
      position: 0,
    });
    await expect(moveNode({
      ...input(documentId, 1, bus),
      nodeId: added.node.id,
      parentId: rootId,
      position: 0,
    })).rejects.toMatchObject({code: 'TreeVersionConflict'});
    await bus.stop();
  });

  it('rejects a cycle and a root move', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId, rootId} = await tree(records.blankTree, bus);
    const parent = await addTreeNode({
      ...input(documentId, 1, bus),
      parentId: rootId,
      sectionTypeKey: 'section',
      placementKey: null,
      position: 0,
    });
    const child = await addTreeNode({
      ...input(documentId, 2, bus),
      parentId: parent.node.id,
      sectionTypeKey: 'section',
      placementKey: null,
      position: 0,
    });
    await expect(moveNode({
      ...input(documentId, 3, bus),
      nodeId: parent.node.id,
      parentId: child.node.id,
      position: 0,
    })).rejects.toMatchObject({code: 'TreeCycle'});
    await expect(moveNode({
      ...input(documentId, 3, bus),
      nodeId: rootId,
      parentId: null,
      position: 0,
    })).rejects.toMatchObject({code: 'TreeRootMutation'});
    await bus.stop();
  });
});
