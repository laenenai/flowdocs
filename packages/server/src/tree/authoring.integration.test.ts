import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {
  parseTreeTemplateManifest,
  type TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {addTreeNode, removeTreeNode, renameTreeNode, type AuthoringInput} from './authoring.js';
import {classifyTreeContentDocument} from './content-access.js';
import {assertDocumentDeleteAllowed} from './delete-policy.js';
import {MemoryTreeEventBus, type TreeNotification} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {moveNode} from './move.js';
import {isTreeContainer, isTreeContentDocument, loadTreeRows} from './tree-db.js';

const OWNER_CAPABILITIES = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const CLAIMS = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const owner = {id: 'tree-authoring-owner', name: 'Tree Owner'};
const actor = {id: 'tree-authoring-actor', name: 'Actual Caller'};
const run = randomUUID();
const treeIds: string[] = [];
let nested: TemplateRecord;
let selected: TemplateRecord;
let manifest: TreeTemplateManifest;

function makeManifest(): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    schema: 3, kind: 'tree', id: `test/authoring-${run}`, version: '1.0.0',
    defaultLocale: 'en', label: 'Authoring integration',
    acl: {
      owner: {label: 'Owner', capabilities: [...OWNER_CAPABILITIES]},
      viewer: {label: 'Viewer', capabilities: ['read']},
    },
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'any',
      minChildren: 0, maxChildren: null, renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {
      document: {label: 'Document', content: {kind: 'document'}},
      note: {
        label: 'Note',
        content: {kind: 'document', template: {id: nested.templateId, version: nested.version}},
        acl: {
          owner: [...OWNER_CAPABILITIES], viewer: ['read'],
        },
      },
    },
    tree: {root: {
      key: 'root', type: 'document', label: 'Root',
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'any',
        minChildren: 0, maxChildren: null, renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [
        {key: 'required', type: 'document', label: 'Required', authoring: {presence: 'required'}, children: []},
        {key: 'protected', type: 'document', label: 'Protected', authoring: {presence: 'optional', initial: 'included', removal: 'forbid'}, children: []},
        {key: 'packet', type: 'document', label: 'Packet', authoring: {presence: 'optional', initial: 'omitted', renamable: false}, children: [
          {key: 'packet-note', type: 'note', label: 'Packet note', authoring: {presence: 'optional', initial: 'included'}, children: []},
        ]},
        {key: 'folder', type: 'document', label: 'Folder', authoring: {presence: 'optional', initial: 'omitted', removal: 'promote'}, children: []},
      ],
    }},
  });
}

async function startedBus() {
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const notifications: TreeNotification[] = [];
  bus.subscribe((entry) => notifications.push(entry));
  return {bus, notifications};
}

async function newTree() {
  const documentId = randomUUID();
  treeIds.push(documentId);
  const {bus, notifications} = await startedBus();
  const created = await instantiateTree({
    id: documentId, bucket: 'default', key: `tree-authoring/${run}/${documentId}`,
    title: 'Authoring tree', owner, actor, template: selected, bus,
  });
  function input(baseVersion: number): AuthoringInput {
    return {documentId, baseVersion, actor, claims: CLAIMS, bus};
  }
  return {documentId, created, bus, notifications, input};
}

async function counts(documentId: string) {
  const [tree, nodes, events, snapshots, content, markers] = await Promise.all([
    pool.query<{tree_version: string}>(`SELECT tree_version FROM document_trees WHERE document_id = $1`, [documentId]),
    pool.query<{count: string}>(`SELECT count(*)::text AS count FROM document_nodes WHERE document_id = $1`, [documentId]),
    pool.query<{count: string}>(`SELECT count(*)::text AS count FROM document_tree_events WHERE document_id = $1`, [documentId]),
    pool.query<{count: string}>(`SELECT count(*)::text AS count FROM document_tree_snapshots WHERE document_id = $1`, [documentId]),
    pool.query<{count: string}>(`SELECT count(*)::text AS count FROM documents WHERE bucket = 'default' AND key LIKE $1`, [`.flowdoc-tree/${documentId}/%`]),
    pool.query<{count: string}>(`SELECT count(*)::text AS count FROM document_tree_content WHERE tree_document_id = $1`, [documentId]),
  ]);
  return {
    version: Number(tree.rows[0]!.tree_version), nodes: Number(nodes.rows[0]!.count),
    events: Number(events.rows[0]!.count), snapshots: Number(snapshots.rows[0]!.count),
    content: Number(content.rows[0]!.count), markers: Number(markers.rows[0]!.count),
  };
}

async function expectNoWrite(documentId: string, before: Awaited<ReturnType<typeof counts>>) {
  expect(await counts(documentId)).toEqual(before);
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  nested = await publishTemplate({
    manifest: {
      schema: 1, id: `test/authoring-nested-${run}`, version: '1.0.0',
      defaultLocale: 'en', label: 'Nested note',
      approval: {mode: 'single', role: 'reviewer'},
      blocks: [{key: 'body', type: 'paragraph', label: 'Body', required: true, instructions: 'Write the note.'}],
      checks: [],
    },
    scope: 'deployment',
  });
  manifest = makeManifest();
  selected = await publishTemplate({manifest, scope: 'deployment'});
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    const patterns = treeIds.map((id) => `.flowdoc-tree/${id}/%`);
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query(`DELETE FROM documents WHERE id = ANY($1::text[]) OR (bucket = 'default' AND key LIKE ANY($2::text[]))`, [treeIds, patterns]);
    await pool.query('DELETE FROM templates WHERE template_id = ANY($1::text[])', [[selected?.templateId, nested?.templateId].filter(Boolean)]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('transactional policy-aware tree authoring', () => {
  it('adds an optional type with exact pin, owner, actor history, one event/version/snapshot, and normalized positions', async () => {
    const tree = await newTree();
    const before = await counts(tree.documentId);
    const result = await addTreeNode({
      ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'note',
      placementKey: null, position: 999, label: 'Custom note',
    });
    expect(result.treeVersion).toBe(2);
    expect(result.nodes).toHaveLength(1);
    expect(result.node).toMatchObject({
      parentId: tree.created.rootId, position: 2, label: 'Custom note',
      placementKey: null, sectionTypeKey: 'note',
      content: {template: {id: nested.templateId, version: nested.version, manifestHash: nested.manifestHash}},
    });
    const contentId = result.node.contentDocumentId!;
    const document = await pool.query<{
      key: string; title: string; created_by: string; template_id: string; template_version: string;
    }>(`SELECT key, title, created_by, template_id, template_version FROM documents WHERE id = $1`, [contentId]);
    expect(document.rows[0]).toEqual({
      key: `.flowdoc-tree/${tree.documentId}/${result.node.id}`, title: 'Custom note', created_by: owner.id,
      template_id: nested.templateId, template_version: nested.version,
    });
    const history = await pool.query<{actor_id: string; summary: string}>(`SELECT actor_id, summary FROM document_versions WHERE document_id = $1`, [contentId]);
    expect(history.rows).toEqual([{actor_id: actor.id, summary: 'Document created'}]);
    const audit = await pool.query<{type: string; actor_id: string; source: string}>(
      `SELECT e.type, e.actor_id, s.source FROM document_tree_events e
       JOIN document_tree_snapshots s ON s.document_id = e.document_id AND s.tree_version = e.tree_version
       WHERE e.document_id = $1 AND e.tree_version = 2`, [tree.documentId]);
    expect(audit.rows).toEqual([{type: 'tree.node.created', actor_id: actor.id, source: 'mutation'}]);
    expect(tree.notifications.map((entry) => entry.treeVersion)).toEqual([1, 2]);
    expect(await counts(tree.documentId)).toEqual({
      ...before, version: 2, nodes: before.nodes + 1, events: 2, snapshots: 2,
      content: before.content + 1, markers: before.markers + 1,
    });
    const siblings = await loadTreeRows(tree.documentId);
    expect(siblings.filter((entry) => entry.parentId === tree.created.rootId).map((entry) => entry.position)).toEqual([0, 1, 2]);
    await tree.bus.stop();
  });

  it('compiles an omitted static subtree with default labels and a placement map', async () => {
    const tree = await newTree();
    const result = await addTreeNode({
      ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'document',
      placementKey: 'packet', position: 2,
    });
    expect(result.treeVersion).toBe(2);
    expect(result.nodes).toHaveLength(2);
    expect(result.node.label).toBe('Packet');
    expect(result.placementMap).toEqual({packet: result.node.id, 'packet-note': result.nodes[1]!.id});
    expect(result.nodes[1]).toMatchObject({
      parentId: result.node.id, position: 0, label: 'Packet note', placementKey: 'packet-note', sectionTypeKey: 'note',
    });
    expect(Object.keys(result.placementMap!)).toHaveLength(2);
    await tree.bus.stop();
  });

  it('rejects a custom label when static creation is not renamable, with zero writes', async () => {
    const tree = await newTree();
    const before = await counts(tree.documentId);
    await expect(addTreeNode({
      ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'document',
      placementKey: 'packet', position: 2, label: 'Forged label',
    })).rejects.toMatchObject({status: 409, code: 'TreeRenameDenied'});
    await expectNoWrite(tree.documentId, before);
    await tree.bus.stop();
  });

  it('renames and reparents without changing content ID, key, title, pin, or creation history', async () => {
    const tree = await newTree();
    const added = await addTreeNode({
      ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'note',
      placementKey: null, position: 2, label: 'Original title',
    });
    const id = added.node.id;
    const contentId = added.node.contentDocumentId!;
    const originalTitle = await pool.query<{key: string; title: string}>(`SELECT key, title FROM documents WHERE id = $1`, [contentId]);
    const noop = await renameTreeNode({...tree.input(2), nodeId: id, label: 'Original title'});
    expect(noop.treeVersion).toBe(2);
    expect((await counts(tree.documentId)).events).toBe(2);
    const renamed = await renameTreeNode({...tree.input(2), nodeId: id, label: 'Displayed label'});
    expect(renamed.treeVersion).toBe(3);
    const folder = await addTreeNode({
      ...tree.input(3), parentId: tree.created.rootId, sectionTypeKey: 'document', placementKey: 'folder', position: 3,
    });
    const moved = await moveNode({
      ...tree.input(4), nodeId: id, parentId: folder.node.id, position: 99,
    });
    expect(moved).toMatchObject({
      treeVersion: 5,
      from: {parentId: tree.created.rootId, position: 2},
      to: {parentId: folder.node.id, position: 0},
      node: {id, contentDocumentId: contentId, label: 'Displayed label'},
    });
    const after = await pool.query<{key: string; title: string; template_id: string; template_version: string}>(
      `SELECT key, title, template_id, template_version FROM documents WHERE id = $1`, [contentId]);
    expect(after.rows[0]).toMatchObject({...originalTitle.rows[0], template_id: nested.templateId, template_version: nested.version});
    const history = await pool.query(`SELECT count(*)::text AS count FROM document_versions WHERE document_id = $1`, [contentId]);
    expect(Number(history.rows[0]!.count)).toBe(1);
    expect(moved.node.content).toEqual(added.node.content);
    await tree.bus.stop();
  });

  it('promotes direct children contiguously while retaining only the removed node content', async () => {
    const tree = await newTree();
    const folder = await addTreeNode({
      ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'document', placementKey: 'folder', position: 2,
    });
    const first = await addTreeNode({
      ...tree.input(2), parentId: folder.node.id, sectionTypeKey: 'note', placementKey: null, position: 0, label: 'First',
    });
    const second = await addTreeNode({
      ...tree.input(3), parentId: folder.node.id, sectionTypeKey: 'note', placementKey: null, position: 1, label: 'Second',
    });
    const firstContent = first.node.contentDocumentId!;
    const secondContent = second.node.contentDocumentId!;
    const removed = await removeTreeNode({...tree.input(4), nodeId: folder.node.id});
    expect(removed).toMatchObject({
      treeVersion: 5, removal: 'promote', removedNodeIds: [folder.node.id],
      promotedNodeIds: [first.node.id, second.node.id],
      retainedContentDocumentIds: [folder.node.contentDocumentId],
    });
    expect(removed.retainedContentDocumentIds).not.toContain(firstContent);
    expect(removed.retainedContentDocumentIds).not.toContain(secondContent);
    const rows = await loadTreeRows(tree.documentId);
    const rootChildren = rows.filter((entry) => entry.parentId === tree.created.rootId);
    expect(rootChildren.map((entry) => entry.position)).toEqual([0, 1, 2, 3]);
    expect(rootChildren.filter((entry) => entry.id === first.node.id || entry.id === second.node.id).map((entry) => entry.position)).toEqual([2, 3]);
    const markers = await pool.query(`SELECT content_document_id FROM document_tree_content WHERE content_document_id = ANY($1::text[])`, [[folder.node.contentDocumentId, firstContent, secondContent]]);
    expect(markers.rowCount).toBe(3);
    await tree.bus.stop();
  });

  it('retains detached content and denies both ordinary content access and ordinary deletion', async () => {
    const tree = await newTree();
    const added = await addTreeNode({
      ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'note',
      placementKey: null, position: 2,
    });
    const contentId = added.node.contentDocumentId!;
    const removed = await removeTreeNode({...tree.input(2), nodeId: added.node.id});
    expect(removed.removal).toBe('subtree');
    expect(removed.retainedContentDocumentIds).toEqual([contentId]);
    expect(await pool.query(`SELECT 1 FROM documents WHERE id = $1`, [contentId])).toMatchObject({rowCount: 1});
    expect(await classifyTreeContentDocument(contentId)).toMatchObject({nodeId: null, retained: true});
    expect(await isTreeContentDocument(contentId)).toBe(true);
    expect(await isTreeContainer(tree.documentId)).toBe(true);
    await expect(assertDocumentDeleteAllowed(contentId, {
      isTreeContainer, isTreeContentDocument,
    })).rejects.toMatchObject({status: 409, code: 'TreeContentInUse'});
    await tree.bus.stop();
  });

  it.each([
    ['stale version', {status: 409, code: 'TreeVersionConflict'}, 0, 'note', null, 2],
    ['present placement', {status: 409, code: 'TreePlacementConflict'}, 1, 'document', 'required', 2],
    ['unknown reference', {status: 422, code: 'TreeTemplateReferenceInvalid'}, 1, 'unknown', null, 2],
    ['custom position', {status: 422, code: 'TreeInvalidPosition'}, 1, 'note', null, -1],
  ] as const)('denies %s without writes', async (_name, expected, baseVersion, sectionTypeKey, placementKey, position) => {
    const tree = await newTree();
    const before = await counts(tree.documentId);
    await expect(addTreeNode({
      ...tree.input(baseVersion), parentId: tree.created.rootId, sectionTypeKey,
      placementKey, position,
    })).rejects.toMatchObject(expected);
    await expectNoWrite(tree.documentId, before);
    await tree.bus.stop();
  });

  it('enforces root, required, forbid, and non-owner denials before writes or references', async () => {
    const tree = await newTree();
    const before = await counts(tree.documentId);
    await expect(removeTreeNode({...tree.input(1), nodeId: tree.created.rootId}))
      .rejects.toMatchObject({status: 409, code: 'TreeRootMutation', details: {removeReason: 'root'}});
    await expect(removeTreeNode({...tree.input(1), nodeId: tree.created.placementMap.required!}))
      .rejects.toMatchObject({status: 409, code: 'TreeRequiredPlacementViolation', details: {removeReason: 'required'}});
    await expect(removeTreeNode({...tree.input(1), nodeId: tree.created.placementMap.protected!}))
      .rejects.toMatchObject({status: 409, code: 'TreeRemoveDenied', details: {removeReason: 'policy-forbidden'}});
    for (const claims of [
      {role: 'editor', scope: 'tree-wide', binding: {}},
      {role: 'owner', scope: 'section', binding: {nodeId: 'unknown'}},
      {role: 'owner'},
    ] as const) {
      await expect(removeTreeNode({...tree.input(1), claims: claims as never, nodeId: 'unknown-sensitive-id'}))
        .rejects.toMatchObject({status: 403, code: 'TreeForbidden'});
    }
    await expectNoWrite(tree.documentId, before);
    await tree.bus.stop();
  });

  it.each([
    ['document', 'INSERT INTO documents'],
    ['history', 'INSERT INTO document_versions'],
    ['event', 'INSERT INTO document_tree_events'],
  ])('rolls back every node/document/history/orphan/audit write on induced %s failure', async (target, statement) => {
    const tree = await newTree();
    const before = await counts(tree.documentId);
    const originalConnect = pool.connect;
    const connect = originalConnect.bind(pool);
    pool.connect = (async () => {
      const client = await connect();
      const query = client.query.bind(client);
      client.query = ((...args: unknown[]) => {
        const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as {text?: string})?.text ?? '');
        if (sql.includes(statement)) throw new Error(`induced ${target} failure`);
        return (query as (...parameters: unknown[]) => unknown)(...args);
      }) as typeof client.query;
      const release = client.release.bind(client);
      client.release = ((error?: Error | boolean) => {
        client.query = query;
        client.release = release;
        release(error);
      }) as typeof client.release;
      return client;
    }) as typeof pool.connect;
    try {
      await expect(addTreeNode({
        ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'note', placementKey: null, position: 2,
      })).rejects.toThrow(`induced ${target} failure`);
    } finally {
      pool.connect = originalConnect;
    }
    await expectNoWrite(tree.documentId, before);
    await tree.bus.stop();
  });

  it('fails closed for an unavailable outer pin and later same-ID/version hash mismatch without writes', async () => {
    const tree = await newTree();
    try {
      const before = await counts(tree.documentId);
      await pool.query(`UPDATE document_trees SET template_manifest_hash = 'broken-pin' WHERE document_id = $1`, [tree.documentId]);
      await expect(addTreeNode({
        ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'note', placementKey: null, position: 2,
      })).rejects.toMatchObject({status: 409, code: 'TreeTemplateUnavailable'});
      await pool.query(`UPDATE document_trees SET template_manifest_hash = $2 WHERE document_id = $1`, [tree.documentId, selected.manifestHash]);
      await expectNoWrite(tree.documentId, before);

      const first = await addTreeNode({
        ...tree.input(1), parentId: tree.created.rootId, sectionTypeKey: 'note', placementKey: null, position: 2,
      });
      const second = await addTreeNode({
        ...tree.input(2), parentId: tree.created.rootId, sectionTypeKey: 'note', placementKey: null, position: 3,
      });
      expect(first.node.content).toEqual(second.node.content);
      const beforeMismatch = await counts(tree.documentId);
      await pool.query(
        `UPDATE document_nodes
            SET content = jsonb_set(content, '{template,manifestHash}', '"mismatched-hash"'::jsonb, true)
          WHERE document_id = $1 AND id = $2`,
        [tree.documentId, second.node.id],
      );
      // loadTreeRows orders these two by position, so the valid first row
      // populates the cache before the same-ID/version mismatched row.
      await expect(renameTreeNode({
        ...tree.input(3), nodeId: tree.created.rootId, label: 'Must not commit',
      })).rejects.toMatchObject({status: 409, code: 'TreeTemplateUnavailable'});
      await expectNoWrite(tree.documentId, beforeMismatch);
    } finally {
      await tree.bus.stop();
    }
  });
});
