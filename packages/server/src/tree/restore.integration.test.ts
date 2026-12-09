import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import type {Actor} from '../auth-types.js';
import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import type {TemplateRecord} from '../templates/types.js';
import {addTreeNode, type AuthoringInput} from './authoring.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {moveNode} from './move.js';
import {restoreTreeVersion} from './restore.js';

const owner = {id: 'restore-owner', name: 'Restore Owner'};
const actor: Actor = {id: 'restore-actor', name: 'Restore Actor'};
const ownerClaims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const viewerClaims = {role: 'viewer', scope: 'tree-wide', binding: {}} as const;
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
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [
    [...treeIds, ...content.rows.map((row) => row.content_document_id)],
  ]);
  await pool.end();
});

function input(
  documentId: string,
  baseVersion: number,
  bus: MemoryTreeEventBus,
  claims: AuthoringInput['claims'] = ownerClaims,
): AuthoringInput {
  return {documentId, baseVersion, actor, claims, bus};
}

async function tree(template: TemplateRecord, bus: MemoryTreeEventBus) {
  const documentId = randomUUID();
  treeIds.push(documentId);
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-restore/${documentId}`,
    title: 'Restore tree',
    owner,
    actor,
    template,
    bus,
  });
  return {documentId, rootId: created.rootId};
}

describe.skipIf(!TEST_DATABASE_URL)('tree restore', () => {
  it('restores structure and section block rows from an earlier snapshot', async () => {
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
      position: 1,
    });
    await moveNode({
      ...input(documentId, 3, bus),
      nodeId: first.node.id,
      parentId: rootId,
      position: 1,
    });

    const restored = await restoreTreeVersion({
      documentId,
      version: 2,
      baseVersion: 4,
      actor,
      claims: ownerClaims,
      bus,
    });
    await bus.stop();

    expect(restored).toEqual({treeVersion: 5, restoredFrom: 2, noop: false});
    const nodes = await pool.query<{id: string; position: number}>(
      `SELECT id, position FROM document_nodes
        WHERE document_id = $1 ORDER BY parent_id NULLS FIRST, position`,
      [documentId],
    );
    expect(nodes.rows.some((row) => row.id === first.node.id)).toBe(true);
    expect(nodes.rows.some((row) => row.id === second.node.id)).toBe(false);

    const blocks = await pool.query<{block_key: string}>(
      `SELECT block_key FROM tree_section_blocks
        WHERE tree_document_id = $1 AND node_id = $2 ORDER BY ordinal`,
      [documentId, first.node.id],
    );
    expect(blocks.rows.map((row) => row.block_key)).toEqual(['items']);

    const snapshot = await pool.query<{
      snapshot: {nodes: Array<{id: string; blocks: Array<{blockKey: string}>}>};
    }>(
      `SELECT snapshot FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = 5`,
      [documentId],
    );
    const restoredFirst = snapshot.rows[0]?.snapshot.nodes.find(
      (node) => node.id === first.node.id,
    );
    expect(restoredFirst?.blocks.map((block) => block.blockKey)).toEqual(['items']);
  });

  it('rejects a non-owner before changing the tree', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId} = await tree(records.blankTree, bus);
    await expect(restoreTreeVersion({
      documentId,
      version: 1,
      baseVersion: 1,
      actor,
      claims: viewerClaims,
      bus,
    })).rejects.toMatchObject({code: 'TreeForbidden'});
    await bus.stop();
  });

  it('treats restoring the current structure as a no-op', async () => {
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const {documentId} = await tree(records.blankTree, bus);
    await expect(restoreTreeVersion({
      documentId,
      version: 1,
      baseVersion: 1,
      actor,
      claims: ownerClaims,
      bus,
    })).resolves.toEqual({treeVersion: 1, restoredFrom: 1, noop: true});
    await bus.stop();
  });
});
