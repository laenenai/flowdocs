import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {afterAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {ensureBuiltInTreeTemplates} from '../templates/default-tree.js';
import type {TemplateRecord} from '../templates/types.js';
import {
  addTreeNode,
  findSectionNodeByContentDocument,
  removeTreeNode,
  renameSectionTitle,
  renameTreeNode,
  transactTreeMove,
  type AuthoringInput,
} from './authoring.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import type {TreeClaims} from './types.js';

const CLAIMS = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const EDITOR_CLAIMS = {role: 'editor', scope: 'tree-wide', binding: {}} as const;
const VIEWER_CLAIMS = {role: 'viewer', scope: 'tree-wide', binding: {}} as const;
const owner = {id: 'authoring-owner', name: 'Tree Owner'};
const actor = {id: 'authoring-actor', name: 'Actual Caller'};
const treeIds: string[] = [];
let records: Awaited<ReturnType<typeof ensureBuiltInTreeTemplates>>;

async function newTree(template: TemplateRecord) {
  const documentId = randomUUID();
  treeIds.push(documentId);
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const created = await instantiateTree({
    id: documentId,
    bucket: 'default',
    key: `tree-authoring/${documentId}`,
    title: 'Authoring tree',
    owner,
    actor,
    template,
    bus,
  });
  const input = (baseVersion: number): AuthoringInput => ({
    documentId,
    baseVersion,
    actor,
    claims: CLAIMS,
    bus,
  });
  const inputAs = (baseVersion: number, claims: TreeClaims): AuthoringInput => ({
    ...input(baseVersion),
    claims,
  });
  return {documentId, created, input, inputAs};
}

async function contentIds(documentId: string): Promise<string[]> {
  const result = await pool.query<{content_document_id: string}>(
    `SELECT content_document_id FROM document_nodes
      WHERE document_id = $1 AND content_document_id IS NOT NULL`,
    [documentId],
  );
  return result.rows.map((row) => row.content_document_id);
}

async function nodeRow(
  nodeId: string,
): Promise<{label: string; contentDocumentId: string | null}> {
  const result = await pool.query<{
    label: string;
    content_document_id: string | null;
  }>(
    `SELECT label, content_document_id FROM document_nodes WHERE id = $1`,
    [nodeId],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error(`Missing node ${nodeId}`);
  return {label: row.label, contentDocumentId: row.content_document_id};
}

async function lastTreeEvent(
  documentId: string,
): Promise<{labelOnly?: boolean; type: string; label?: string; previousLabel?: string}> {
  const event = await pool.query<{
    event: {labelOnly?: boolean; type: string; label?: string; previousLabel?: string};
  }>(
    `SELECT payload AS event FROM document_tree_events
      WHERE document_id = $1
      ORDER BY event_seq DESC
      LIMIT 1`,
    [documentId],
  );
  const row = event.rows[0];
  if (row === undefined) throw new Error(`Missing tree event for ${documentId}`);
  return row.event;
}

async function cleanup(): Promise<void> {
  const ids = [...treeIds];
  const content: string[] = [];
  for (const id of ids) content.push(...(await contentIds(id)));
  await pool.query('DELETE FROM tree_section_blocks WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_section_block_lock_events WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_review_events WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM tree_section_signoffs WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [ids]);
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[]) OR id = ANY($2::text[])', [ids, content]);
}

describe.skipIf(!TEST_DATABASE_URL)('tree authoring v1', () => {
  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  it('adds the first root-level section and nested children to a blank tree', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const root = tree.created.rootId;
    const first = await addTreeNode({
      ...tree.input(1),
      parentId: root,
      sectionTypeKey: 'section',
      placementKey: null,
      position: 0,
      label: 'First',
    });
    const nested = await addTreeNode({
      ...tree.input(2),
      parentId: first.node.id,
      sectionTypeKey: 'section',
      placementKey: null,
      position: 0,
      label: 'Nested',
    });
    expect(nested.node.parentId).toBe(first.node.id);
    const rows = await pool.query(
      `SELECT id FROM document_nodes WHERE document_id = $1`,
      [tree.documentId],
    );
    expect(rows.rows).toHaveLength(3);
    const events = await pool.query<{count: string}>(
      `SELECT count(*)::text AS count FROM tree_review_events WHERE tree_document_id = $1`,
      [tree.documentId],
    );
    expect(events.rows[0]?.count).toBe('0');
  });

  it('renames the root but forbids removing it', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    await expect(
      renameTreeNode({...tree.input(1), nodeId: tree.created.rootId, label: 'Renamed'}),
    ).resolves.toBeTruthy();
    await expect(
      removeTreeNode({...tree.input(2), nodeId: tree.created.rootId}),
    ).rejects.toMatchObject({status: 409});
  });

  it('seeds block rows when a structured section type is added', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.defaultTree);
    const added = await addTreeNode({
      ...tree.input(1),
      parentId: tree.created.rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 0,
    });
    const blocks = await pool.query<{block_key: string; locked: boolean}>(
      `SELECT block_key, locked FROM tree_section_blocks WHERE node_id = $1`,
      [added.node.id],
    );
    expect(blocks.rows.map((row) => row.block_key)).toEqual(['items']);
    expect(blocks.rows[0]?.locked).toBe(false);
    const content = await pool.query<{key: string}>(
      `SELECT key FROM documents WHERE id = $1`,
      [added.node.contentDocumentId],
    );
    expect(content.rows[0]?.key).toBe(
      `.flowdoc-tree/${tree.documentId}/${added.node.id}`,
    );
  });

  it('moves a node and preserves its section block rows and snapshot positions', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.defaultTree);
    const added = await addTreeNode({
      ...tree.input(1),
      parentId: tree.created.rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 0,
    });
    await addTreeNode({
      ...tree.input(2),
      parentId: tree.created.rootId,
      sectionTypeKey: 'details',
      placementKey: null,
      position: 1,
    });
    const before = await pool.query(
      `SELECT block_id, block_key FROM tree_section_blocks WHERE node_id = $1 ORDER BY ordinal`,
      [added.node.id],
    );
    const moved = await transactTreeMove({
      ...tree.input(3),
      nodeId: added.node.id,
      parentId: tree.created.rootId,
      position: 1,
    });
    expect(moved.node.position).toBe(1);
    const after = await pool.query(
      `SELECT block_id, block_key FROM tree_section_blocks WHERE node_id = $1 ORDER BY ordinal`,
      [added.node.id],
    );
    expect(after.rows).toEqual(before.rows);
    const snapshot = await pool.query<{snapshot: {nodes: Array<{id: string; position: number}>}}>(
      `SELECT snapshot FROM document_tree_snapshots
        WHERE document_id = $1 AND tree_version = 4`,
      [tree.documentId],
    );
    expect(snapshot.rows[0]?.snapshot.nodes.find((node) => node.id === added.node.id)?.position).toBe(1);
  });

  it('renames a section title for an editor and emits a label-only event', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    const renamed = await renameSectionTitle({
      ...tree.inputAs(1, EDITOR_CLAIMS),
      nodeId: tree.created.rootId,
      contentDocumentId: before.contentDocumentId!,
      label: 'Edited title',
    });
    expect(renamed.treeVersion).toBe(2);
    expect(renamed.node.label).toBe('Edited title');
    expect(await nodeRow(tree.created.rootId)).toMatchObject({
      label: 'Edited title',
      contentDocumentId: before.contentDocumentId,
    });
    expect(await lastTreeEvent(tree.documentId)).toMatchObject({
      type: 'tree.node.renamed',
      labelOnly: true,
      label: 'Edited title',
      previousLabel: before.label,
    });
  });

  it('forbids a viewer from renaming a section title', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    await expect(
      renameSectionTitle({
        ...tree.inputAs(1, VIEWER_CLAIMS),
        nodeId: tree.created.rootId,
        contentDocumentId: before.contentDocumentId!,
        label: 'Denied title',
      }),
    ).rejects.toMatchObject({status: 403, code: 'TreeForbidden'});
    expect((await nodeRow(tree.created.rootId)).label).toBe(before.label);
  });

  it('forbids a non-canonical owner claim from renaming a section title', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    await expect(
      renameSectionTitle({
        ...tree.inputAs(1, {role: 'owner'}),
        nodeId: tree.created.rootId,
        contentDocumentId: before.contentDocumentId!,
        label: 'Legacy owner title',
      }),
    ).rejects.toMatchObject({status: 403, code: 'TreeForbidden'});
    expect((await nodeRow(tree.created.rootId)).label).toBe(before.label);
  });

  it('rejects a section title edit whose content document does not match the node', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    await expect(
      renameSectionTitle({
        ...tree.inputAs(1, EDITOR_CLAIMS),
        nodeId: tree.created.rootId,
        contentDocumentId: randomUUID(),
        label: 'Wrong target',
      }),
    ).rejects.toMatchObject({status: 409, code: 'TreeVersionConflict'});
    expect((await nodeRow(tree.created.rootId)).label).toBe(before.label);
  });

  it('rejects a stale section title edit', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    await expect(
      renameSectionTitle({
        ...tree.inputAs(0, EDITOR_CLAIMS),
        nodeId: tree.created.rootId,
        contentDocumentId: before.contentDocumentId!,
        label: 'Stale title',
      }),
    ).rejects.toMatchObject({status: 409, code: 'TreeVersionConflict'});
    expect((await nodeRow(tree.created.rootId)).label).toBe(before.label);
  });

  it('finds a live section node by its content document id', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    await expect(
      findSectionNodeByContentDocument(before.contentDocumentId!),
    ).resolves.toEqual({treeId: tree.documentId, nodeId: tree.created.rootId});
    await expect(findSectionNodeByContentDocument(randomUUID())).resolves.toBeNull();
  });

  it('emits an owner rename without labelOnly', async () => {
    records = await ensureBuiltInTreeTemplates();
    const tree = await newTree(records.blankTree);
    const before = await nodeRow(tree.created.rootId);
    await renameTreeNode({
      ...tree.input(1),
      nodeId: tree.created.rootId,
      label: 'Owner title',
    });
    const event = await lastTreeEvent(tree.documentId);
    expect(event).toMatchObject({
      type: 'tree.node.renamed',
      label: 'Owner title',
      previousLabel: before.label,
    });
    expect(event).not.toHaveProperty('labelOnly');
  });
});
