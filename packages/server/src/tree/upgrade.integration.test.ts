import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {addTreeNode} from './authoring.js';
import {instantiateTree} from './instantiate.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {loadTreeRows} from './tree-db.js';
import {applyTreeTemplate, previewTreeTemplate} from './upgrade.js';
import {treeTemplateUpgradePlanHash} from './template-upgrade.js';

const run = randomUUID();
const treeId = `test/upgrade-${run}`;
const invalidTreeId = `test/upgrade-invalid-${run}`;
const actor = {id: 'upgrade-owner', name: 'Upgrade Owner'};
const ownerClaims = {role: 'owner', scope: 'tree-wide', binding: {}} as const;
let current: TemplateRecord;
let target: TemplateRecord;
let other: TemplateRecord;
const documents = new Set<string>();

function manifest(version: string, id = treeId): TreeTemplateManifest {
  return {
    schema: 3, kind: 'tree', id, version, defaultLocale: 'en', label: 'Upgrade tree',
    acl: {owner: {label: 'Owner', capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']}},
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'any', minChildren: 0,
      maxChildren: null, renamable: true, movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: 'Document', content: {kind: 'document'}}},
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
  const targetManifest = manifest('1.1.0');
  targetManifest.tree.root.children.push({
    key: 'appendix', type: 'document', label: 'Appendix', children: [],
    authoring: {presence: 'required'},
  });
  target = await publishTemplate({manifest: targetManifest, scope: 'deployment'});
  other = await publishTemplate({manifest: manifest('1.0.0', `${treeId}-other`), scope: 'deployment'});
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    const ids = [...documents];
    await pool.query(`DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])`, [ids]);
    await pool.query(`DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])`, [ids]);
    await deleteTreeFixtures(ids);
    await pool.query(`DELETE FROM documents WHERE bucket = 'default' AND key LIKE ANY($1::text[])`, [ids.map((id) => `.flowdoc-tree/${id}/%`)]);
    await pool.query(`DELETE FROM templates WHERE template_id = ANY($1::text[])`, [[treeId, `${treeId}-other`, invalidTreeId]]);
    await pool.end();
  }
});

describe.skipIf(!TEST_DATABASE_URL)('current-pin template upgrade', () => {
  it('previews deterministically and atomically applies only necessary additions with current ACLs', async () => {
    const id = randomUUID();
    documents.add(id);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const created = await instantiateTree({
      id, bucket: 'default', key: `upgrade/${id}`, title: 'Upgrade', owner: actor,
      actor, template: current, bus,
    });
    const rootId = created.rootId;
    const rootContentId = (await loadTreeRows(id))[0]!.contentDocumentId;
    await pool.query(`UPDATE document_nodes SET acl = '{"intruder":["manage_tree"]}' WHERE document_id = $1 AND id = $2`, [id, rootId]);

    const first = await previewTreeTemplate({documentId: id, templateVersion: '1.1.0', claims: ownerClaims});
    const second = await previewTreeTemplate({documentId: id, templateVersion: '1.1.0', claims: ownerClaims});
    expect(second).toEqual(first);
    expect(first.target).toEqual({id: treeId, version: '1.1.0', manifestHash: target.manifestHash});
    const unchangedPin = await pool.query(`SELECT template_version FROM document_trees WHERE document_id = $1`, [id]);
    expect(unchangedPin.rows[0]).toEqual({template_version: '1.0.0'});

    await expect(applyTreeTemplate({
      documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
      templateVersion: '1.1.0', planHash: 'sha256:hostile',
    })).rejects.toMatchObject({status: 409, code: 'TreeTemplateUpgradePlanConflict'});
    await expect(applyTreeTemplate({
      documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
      templateVersion: '1.0.0', planHash: first.planHash,
    })).rejects.toMatchObject({status: 409});
    await expect(applyTreeTemplate({
      documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
      templateVersion: '1.0.0', planHash: first.planHash,
    })).rejects.toMatchObject({code: 'TreeTemplateUpgradeEmpty'});

    await expect(previewTreeTemplate({
      documentId: id, templateVersion: '1.0.0', claims: ownerClaims,
    })).rejects.toMatchObject({code: 'TreeTemplateUpgradeEmpty'});
    await expect(previewTreeTemplate({
      documentId: id, templateVersion: '1.0.0', targetTemplateId: other.templateId, claims: ownerClaims,
    } as never)).rejects.toMatchObject({code: 'TreeTemplateUpgradeConflict'});

    const mutations = [
      (plan: typeof first) => { plan.target.manifestHash = 'sha256:forged-pin'; },
      (plan: typeof first) => { plan.conflicts.push({code: 'invalid-graph'}); },
      (plan: typeof first) => { plan.operations = []; },
    ];
    for (const mutate of mutations) {
      const hostile = structuredClone(first);
      mutate(hostile);
      await expect(applyTreeTemplate({
        documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
        templateVersion: '1.1.0', planHash: treeTemplateUpgradePlanHash(hostile),
      })).rejects.toMatchObject({status: 409, code: 'TreeTemplateUpgradePlanConflict'});
    }

    const applied = await applyTreeTemplate({
      documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
      templateVersion: '1.1.0', planHash: first.planHash,
    });
    expect(applied).toEqual({treeVersion: 2, template: first.target});
    const rows = await loadTreeRows(id);
    expect(rows.find((row) => row.id === rootId)).toMatchObject({
      contentDocumentId: rootContentId, acl: current.manifest.schema === 3 ? {
        owner: ['read', 'comment', 'edit', 'review', 'manage_tree'],
      } : {},
    });
    expect(rows.find((row) => row.placementKey === 'appendix')).toMatchObject({
      parentId: rootId, sectionTypeKey: 'document', content: {kind: 'document', template: null},
    });
    expect(rows.find((row) => row.placementKey === 'appendix')?.contentDocumentId).not.toBe(rootContentId);
    const audit = await pool.query(
      `SELECT e.type, s.snapshot, t.template_id, t.template_version, t.template_manifest_hash
         FROM document_tree_events e
         JOIN document_tree_snapshots s ON s.document_id = e.document_id AND s.tree_version = e.tree_version
         JOIN document_trees t ON t.document_id = e.document_id
        WHERE e.document_id = $1 AND e.tree_version = 2`, [id],
    );
    expect(audit.rows[0]).toMatchObject({
      type: 'tree.template.applied', template_id: treeId, template_version: '1.1.0',
      template_manifest_hash: target.manifestHash,
      snapshot: {schema: 2, source: 'mutation', template: first.target, policySource: 'pinned-template'},
    });
    expect(JSON.stringify(audit.rows[0]?.snapshot)).not.toContain('intruder');

    await publishTemplate({manifest: manifest('1.2.0'), scope: 'deployment'});
    const next = await previewTreeTemplate({documentId: id, templateVersion: '1.2.0', claims: ownerClaims});
    await expect(applyTreeTemplate({
      documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
      templateVersion: '1.2.0', planHash: next.planHash,
    })).rejects.toMatchObject({status: 409, code: 'TreeVersionConflict', details: {currentVersion: 2}});
    // Simulate out-of-band drift after a valid preview without changing the
    // advertised tree version; apply must recompute and reject the old hash.
    await pool.query(`UPDATE document_nodes SET placement_key = 'drifted-placement' WHERE document_id = $1 AND id = $2`, [id, rootId]);
    await expect(applyTreeTemplate({
      documentId: id, baseVersion: 2, actor, claims: ownerClaims, bus,
      templateVersion: '1.2.0', planHash: next.planHash,
    })).rejects.toMatchObject({status: 409, code: 'TreeTemplateUpgradePlanConflict'});
    await pool.query(`UPDATE document_nodes SET placement_key = 'root' WHERE document_id = $1 AND id = $2`, [id, rootId]);
    await bus.stop();
  });

  it('returns final-graph conflicts in preview and rejects apply without writes', async () => {
    const currentRecord = await publishTemplate({manifest: manifest('1.0.0', invalidTreeId), scope: 'deployment'});
    const targetManifest = manifest('1.1.0', invalidTreeId);
    targetManifest.tree.root.authoring = {...targetManifest.tree.root.authoring, addChildren: 'none'};
    await publishTemplate({manifest: targetManifest, scope: 'deployment'});
    const id = randomUUID();
    documents.add(id);
    const bus = new MemoryTreeEventBus();
    await bus.start();
    const created = await instantiateTree({
      id, bucket: 'default', key: `upgrade-invalid/${id}`, title: 'Invalid upgrade', owner: actor,
      actor, template: currentRecord, bus,
    });
    await addTreeNode({
      documentId: id, baseVersion: 1, actor, claims: ownerClaims, bus,
      parentId: created.rootId, sectionTypeKey: 'document', placementKey: null, position: 0,
    });
    const before = await pool.query(`SELECT tree_version FROM document_trees WHERE document_id = $1`, [id]);
    const plan = await previewTreeTemplate({documentId: id, templateVersion: '1.1.0', claims: ownerClaims});
    expect(plan.conflicts).toEqual(expect.arrayContaining([expect.objectContaining({code: 'invalid-graph'})]));
    await expect(applyTreeTemplate({
      documentId: id, baseVersion: 2, actor, claims: ownerClaims, bus,
      templateVersion: '1.1.0', planHash: plan.planHash,
    })).rejects.toMatchObject({status: 409, code: 'TreeTemplateUpgradeConflict'});
    const after = await pool.query(`SELECT tree_version FROM document_trees WHERE document_id = $1`, [id]);
    expect(after.rows).toEqual(before.rows);
    await bus.stop();
  });
});
