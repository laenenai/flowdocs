import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {addTreeNode, removeTreeNode, renameSectionTitle, renameTreeNode, transactTreeMove, type AuthoringInput} from './authoring.js';
import {createTreeRoomInvalidator, type TreeRoomInvalidator} from './connection-invalidator.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {restoreTreeVersion} from './restore.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {listTreeContentDocumentIds, loadTreeEventHead, loadTreeRoomEventHead, loadTreeRows} from './tree-db.js';
import {applyTreeTemplate, previewTreeTemplate} from './upgrade.js';

const run = randomUUID();
const templateId = `test/connection-invalidator-${run}`;
const actor = {id: 'invalidator-owner', name: 'Invalidator Owner'};
const claims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
const documents = new Set<string>();
let current: TemplateRecord;
let target: TemplateRecord;

function manifest(version: string): TreeTemplateManifest {
  return {
    schema: 1, kind: 'tree', id: templateId, version,
    defaultLocale: 'en', label: 'Invalidator test',
    acl: {owner: {label: 'Owner', capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']}},
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'any', minChildren: 0,
      maxChildren: null, renamable: true, movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: 'Document', content: {kind: 'document'}, blocks: [], checks: [], review: 'none'}},
    tree: {root: {
      key: 'root', type: 'document', label: 'Root', children: [],
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'any', minChildren: 0,
        maxChildren: null, renamable: true, movable: {reorder: false, reparent: false},
      },
    }},
  };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  current = await publishTemplate({manifest: manifest('1.0.0'), scope: 'deployment'});
  const next = manifest('1.1.0');
  next.tree.root.children.push({key: 'appendix', type: 'document', label: 'Appendix', children: [], authoring: {presence: 'required'}});
  target = await publishTemplate({manifest: next, scope: 'deployment'});
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    const ids = [...documents];
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [ids]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [ids]);
    await deleteTreeFixtures(ids);
    await pool.query(`DELETE FROM documents WHERE bucket = 'default' AND key LIKE ANY($1::text[])`, [ids.map((id) => `.flowdoc-tree/${id}/%`)]);
    await pool.query('DELETE FROM templates WHERE template_id = $1', [templateId]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('durable tree room invalidation', () => {
  it('invalidates every real structural/history/apply mutation, includes retained rooms, and skips no-ops', async () => {
    const id = randomUUID();
    documents.add(id);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const closed: string[] = [];
    const calls: Array<{treeId: string; eventSeq: number}> = [];
    const inner = createTreeRoomInvalidator({
      closeConnections: (documentId) => closed.push(documentId),
      listTreeContentDocumentIds,
      loadTreeEventHead: (treeId) => loadTreeEventHead([treeId]),
      now: Date.now,
      reconciliationMs: 60_000,
    });
    const invalidator: TreeRoomInvalidator = {
      ...inner,
      async invalidateTree(treeId, eventSeq) {
        calls.push({treeId, eventSeq});
        await inner.invalidateTree(treeId, eventSeq);
      },
    };
    const common = {documentId: id, actor, claims, bus, invalidator};
    const expectLatestInvalidation = async (count: number) => {
      expect(calls).toHaveLength(count);
      expect(calls.at(-1)).toEqual({treeId: id, eventSeq: await loadTreeEventHead([id])});
    };
    const created = await instantiateTree({
      id, bucket: 'default', key: `invalidator/${id}`, title: 'Invalidator',
      owner: actor, actor, template: current, bus, invalidator,
    });
    await expectLatestInvalidation(1);
    const rootContentId = (await loadTreeRows(id)).find((row) => row.id === created.rootId)!.contentDocumentId!;
    invalidator.trackAdmission({treeId: id, documentId: rootContentId, connectionId: 'root-writer', eventSeq: calls[0]!.eventSeq, expiresAt: Date.now() + 60_000});

    const input = (baseVersion: number): AuthoringInput => ({...common, baseVersion});
    const added = await addTreeNode({...input(1), parentId: created.rootId, sectionTypeKey: 'document', placementKey: null, position: 0, label: 'Child'});
    await expectLatestInvalidation(2);
    await addTreeNode({...input(2), parentId: created.rootId, sectionTypeKey: 'document', placementKey: null, position: 1, label: 'Second child'});
    const renamed = await renameTreeNode({...input(3), nodeId: created.rootId, label: 'Renamed root'});
    expect(renamed.treeVersion).toBe(4);
    await renameTreeNode({...input(4), nodeId: created.rootId, label: 'Renamed root'});
    expect(calls).toHaveLength(4);
    const moved = await transactTreeMove({...input(4), nodeId: added.node.id, parentId: created.rootId, position: 1});
    expect(moved.treeVersion).toBe(5);
    const priorEventCalls = calls.length;
    const noEventMove = await transactTreeMove({...input(5), nodeId: added.node.id, parentId: created.rootId, position: moved.to.position});
    expect(noEventMove.eventSeq).toBeUndefined();
    expect(calls).toHaveLength(priorEventCalls);

    const removedContentId = added.node.contentDocumentId!;
    await removeTreeNode({...input(5), nodeId: added.node.id});
    expect(await listTreeContentDocumentIds(id)).toEqual(expect.arrayContaining([rootContentId, removedContentId]));
    expect(closed).toEqual(expect.arrayContaining([rootContentId, removedContentId]));
    await restoreTreeVersion({...input(6), version: 5});
    await expectLatestInvalidation(7);
    const restoredNoop = await restoreTreeVersion({...input(7), version: 7});
    expect(restoredNoop.noop).toBe(true);
    expect(calls).toHaveLength(7);

    const plan = await previewTreeTemplate({documentId: id, templateVersion: '1.1.0', claims});
    await applyTreeTemplate({...input(7), templateVersion: target.version, planHash: plan.planHash});
    await expectLatestInvalidation(8);
    expect(() => invalidator.assertUpdateAllowed('root-writer', rootContentId)).toThrow(/generation|revoked|closed/i);
    invalidator.close();
    await bus.stop();
  });

  it('does not invalidate content rooms for a label-only section title edit', async () => {
    const id = randomUUID();
    documents.add(id);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const calls: Array<{treeId: string; eventSeq: number}> = [];
    const inner = createTreeRoomInvalidator({
      closeConnections: () => undefined,
      listTreeContentDocumentIds,
      loadTreeEventHead: (treeId) => loadTreeEventHead([treeId]),
      now: Date.now,
      reconciliationMs: 60_000,
    });
    const invalidator: TreeRoomInvalidator = {
      ...inner,
      async invalidateTree(treeId, eventSeq) {
        calls.push({treeId, eventSeq});
        await inner.invalidateTree(treeId, eventSeq);
      },
    };
    const created = await instantiateTree({
      id, bucket: 'default', key: `invalidator/${id}`, title: 'Label only',
      owner: actor, actor, template: current, bus, invalidator,
    });
    expect(calls).toHaveLength(1);
    const notifications: Array<{invalidateRooms?: boolean}> = [];
    bus.subscribe((notification) => notifications.push(notification));
    const root = (await loadTreeRows(id)).find((row) => row.id === created.rootId)!;
    const renamed = await renameSectionTitle({
      documentId: id, baseVersion: 1, actor, claims, bus, invalidator,
      nodeId: root.id, contentDocumentId: root.contentDocumentId!, label: 'Label-only title',
    });
    expect(renamed.treeVersion).toBe(2);
    expect(renamed.node.label).toBe('Label-only title');
    expect(calls).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({documentId: id, invalidateRooms: false});
    const ownerRename = await renameTreeNode({
      documentId: id, baseVersion: 2, actor, claims, bus, invalidator,
      nodeId: root.id, label: 'Owner retitle',
    });
    expect(ownerRename.treeVersion).toBe(3);
    expect(calls).toHaveLength(2);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]?.invalidateRooms).toBeUndefined();
    expect(notifications[1]).not.toHaveProperty('invalidateRooms');
    invalidator.close();
    await bus.stop();
  });

  it('keeps label-only title edits room-neutral through reconcileNow but still fences structural renames', async () => {
    const id = randomUUID();
    documents.add(id);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const closed: string[] = [];
    const invalidator = createTreeRoomInvalidator({
      closeConnections: (documentId) => closed.push(documentId),
      listTreeContentDocumentIds,
      // Production wires the room fence to this cursor, not the full SSE head.
      loadTreeEventHead: (treeId) => loadTreeRoomEventHead([treeId]),
      now: Date.now,
      reconciliationMs: 60_000,
    });
    try {
      const created = await instantiateTree({
        id, bucket: 'default', key: `invalidator/${id}`, title: 'Reconcile label only',
        owner: actor, actor, template: current, bus, invalidator,
      });
      const root = (await loadTreeRows(id)).find((row) => row.id === created.rootId)!;
      const roomHeadBefore = await loadTreeRoomEventHead([id]);
      const fullHeadBefore = await loadTreeEventHead([id]);
      // Instantiation itself closed the room once; measure only reconciliation.
      closed.length = 0;
      invalidator.trackAdmission({
        treeId: id, documentId: root.contentDocumentId!, connectionId: 'section-writer',
        eventSeq: roomHeadBefore, expiresAt: Date.now() + 60_000,
      });

      const renamed = await renameSectionTitle({
        documentId: id, baseVersion: 1, actor, claims, bus, invalidator,
        nodeId: root.id, contentDocumentId: root.contentDocumentId!, label: 'Label-only title',
      });
      expect(renamed.treeVersion).toBe(2);
      expect(renamed.node.label).toBe('Label-only title');
      // The full stream advanced, but the room-fence cursor did not.
      expect(await loadTreeEventHead([id])).toBeGreaterThan(fullHeadBefore);
      expect(await loadTreeRoomEventHead([id])).toBe(roomHeadBefore);

      await invalidator.reconcileNow();
      expect(closed).toEqual([]);
      expect(() => invalidator.assertUpdateAllowed('section-writer', root.contentDocumentId!)).not.toThrow();
      expect(invalidator.admissionAllowed()).toBe(true);

      // Contrast: an owner structural rename still advances the room head, so
      // the next reconciliation fences the admission and closes the room.
      await renameTreeNode({
        documentId: id, baseVersion: 2, actor, claims, bus,
        nodeId: root.id, label: 'Owner retitle',
      });
      expect(await loadTreeRoomEventHead([id])).toBeGreaterThan(roomHeadBefore);
      await invalidator.reconcileNow();
      expect(closed).toEqual(expect.arrayContaining([root.contentDocumentId!]));
      expect(() => invalidator.assertUpdateAllowed('section-writer', root.contentDocumentId!)).toThrow(
        /generation|revoked|closed/i,
      );
    } finally {
      invalidator.close();
      await bus.stop();
    }
  });
});
