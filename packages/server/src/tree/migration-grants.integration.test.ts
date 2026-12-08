import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {signDevToken} from '../auth-dev.js';
import type {DocumentRole, TreeGrant} from '../auth-types.js';
import {pool} from '../db.js';
import {
  BUILT_IN_DEFAULT_TREE,
  ensureBuiltInTreeTemplates,
  OWNER_ONLY_MIGRATION_TREE,
} from '../templates/default-tree.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {approveMigrationGrantChange, previewMigrationGrantChange} from './migration-grants.js';

const run = randomUUID();
const owner = {id: `grant-owner-${run}`, name: 'Grant Owner'};
const treeIds: string[] = [];
let ownerOnlyTemplate: Awaited<ReturnType<typeof ensureBuiltInTreeTemplates>>['ownerOnlyMigrationTree'];

async function fixture() {
  const treeId = randomUUID();
  treeIds.push(treeId);
  const bus = new MemoryTreeEventBus();
  await bus.start();
  const result = await instantiateTree({
    id: treeId, bucket: 'default', key: `migration-grants/${run}/${treeId}`,
    title: 'Owner-only tree', owner, actor: owner, template: ownerOnlyTemplate, bus,
  });
  await pool.query('UPDATE document_trees SET tree_version = 4 WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_tree_events WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = $1', [treeId]);
  return {treeId, rootId: result.rootId, bus};
}

function grant(treeId: string, role: DocumentRole): TreeGrant {
  return {treeId, bucket: 'default', prefix: '', role};
}

async function access(treeId: string, role: DocumentRole = 'owner') {
  return signDevToken({bucket: 'default', role: 'owner', treeGrants: [grant(treeId, role)]});
}

beforeAll(async () => {
  if (TEST_DATABASE_URL) ownerOnlyTemplate = (await ensureBuiltInTreeTemplates()).ownerOnlyMigrationTree;
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    await pool.query('DELETE FROM document_tree_migration_evidence WHERE document_id = ANY($1::text[])', [treeIds]).catch(() => undefined);
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM documents WHERE id = ANY($1::text[]) OR (bucket = $2 AND key LIKE ANY($3::text[]))', [treeIds, 'default', [...treeIds.map((id) => `.flowdoc-tree/${id}/%`), `migration-grants/${run}/%`]]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('owner migration grant review', () => {
  it('previews only for the unbound tree-wide owner and returns a deterministic exact diff/hash', async () => {
    const current = await fixture();
    const app = createApi({closeConnections: vi.fn()} as never, {record: vi.fn()} as never, {treeBus: current.bus});
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {server.once('listening', resolve); server.once('error', reject);});
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const call = (path: string, token: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
        method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers}, body: JSON.stringify(body),
      });
      const path = `/api/documents/${current.treeId}/tree/migration/grants`;
      const target = BUILT_IN_DEFAULT_TREE;
      const ownerPreview = await call(`${path}/preview`, await access(current.treeId), {target});
      expect(ownerPreview.status).toBe(200);
      const preview = await ownerPreview.json() as {diffHash: string; target: {id: string}; diff: {nodes: Array<{principal: string; gained: string[]}>}};
      expect(preview.target.id).toBe(BUILT_IN_DEFAULT_TREE.id);
      expect(preview.diffHash).toMatch(/^[0-9a-f]{64}$/);
      expect(preview.diff.nodes.find((cell) => cell.principal === 'role:viewer')?.gained).toEqual(['read']);
      const repeat = await call(`${path}/preview`, await access(current.treeId), {target});
      expect((await repeat.json() as typeof preview).diffHash).toBe(preview.diffHash);
      for (const role of ['viewer', 'editor', 'reviewer', 'commenter'] as const) {
        const denied = await call(`${path}/preview`, await access(current.treeId, role), {target});
        expect(denied.status).toBe(403);
        expect(await denied.text()).not.toContain('role:viewer');
      }
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('rejects false/missing consent and stale drift, then atomically applies an affirmative reviewed diff', async () => {
    const current = await fixture();
    const notifications: unknown[] = [];
    current.bus.subscribe((entry) => notifications.push(entry));
    const app = createApi({closeConnections: vi.fn()} as never, {record: vi.fn()} as never, {treeBus: current.bus});
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {server.once('listening', resolve); server.once('error', reject);});
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const path = `/api/documents/${current.treeId}/tree/migration/grants`;
    const token = await access(current.treeId);
    const call = (suffix: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}${suffix}`, {
      method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers}, body: JSON.stringify(body),
    });
    try {
      const preview = await (await call('/preview', {target: BUILT_IN_DEFAULT_TREE})).json() as {diffHash: string};
      const beforeInvalidConsent = await pool.query('SELECT template_id, tree_version FROM document_trees WHERE document_id = $1', [current.treeId]);
      for (const approve of [undefined, false, 'true']) {
        const denied = await call('/approve', {target: BUILT_IN_DEFAULT_TREE, diffHash: preview.diffHash, ...(approve === undefined ? {} : {approve})}, {'if-match': '"tree-4"'});
        expect(denied.status).toBe(422);
        expect(await denied.json()).toMatchObject({code: 'TreeMigrationApprovalRequired'});
        expect((await pool.query('SELECT template_id, tree_version FROM document_trees WHERE document_id = $1', [current.treeId])).rows).toEqual(beforeInvalidConsent.rows);
      }
      const staleVersion = await call('/approve', {target: BUILT_IN_DEFAULT_TREE, diffHash: preview.diffHash, approve: true}, {'if-match': '"tree-3"'});
      expect(staleVersion.status).toBe(409);
      const staleDiff = await call('/approve', {target: BUILT_IN_DEFAULT_TREE, diffHash: '0'.repeat(64), approve: true}, {'if-match': '"tree-4"'});
      expect(staleDiff.status).toBe(409);
      expect((await pool.query('SELECT template_id, tree_version FROM document_trees WHERE document_id = $1', [current.treeId])).rows[0]).toEqual({template_id: OWNER_ONLY_MIGRATION_TREE.id, tree_version: '4'});
      const approved = await call('/approve', {target: BUILT_IN_DEFAULT_TREE, diffHash: preview.diffHash, approve: true}, {'if-match': '"tree-4"'});
      expect(approved.status, await approved.text()).toBe(200);
      const state = await pool.query('SELECT template_id, tree_version FROM document_trees WHERE document_id = $1', [current.treeId]);
      expect(state.rows[0]).toEqual({template_id: BUILT_IN_DEFAULT_TREE.id, tree_version: '5'});
      const audit = await pool.query('SELECT type, actor_id, payload FROM document_tree_events WHERE document_id = $1', [current.treeId]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]).toMatchObject({type: 'tree.migration.grants.approved', actor_id: expect.any(String), payload: {diffHash: preview.diffHash, target: {id: BUILT_IN_DEFAULT_TREE.id}}});
      expect((await pool.query("SELECT 1 FROM document_tree_snapshots WHERE document_id = $1 AND tree_version = 5 AND source = 'migration'", [current.treeId])).rows).toHaveLength(1);
      expect(notifications).toHaveLength(1);
      const ordinaryMove = await fetch(`${base}/api/documents/${current.treeId}/tree/move`, {
        method: 'POST', headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json', 'if-match': '"tree-5"'},
        body: JSON.stringify({nodeId: current.rootId, parentId: current.rootId, position: 0}),
      });
      expect(ordinaryMove.status).not.toBe(200);
      expect((await pool.query('SELECT template_id FROM document_trees WHERE document_id = $1', [current.treeId])).rows[0]).toEqual({template_id: BUILT_IN_DEFAULT_TREE.id});
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('fails closed for unsafe targets, non-owner direct callers, and non-owner-only current pins', async () => {
    const current = await fixture();
    const scopedOwner = {role: 'owner', scope: 'section', binding: {nodeId: current.rootId, documentId: randomUUID()}} as const;
    await expect(previewMigrationGrantChange({documentId: current.treeId, target: BUILT_IN_DEFAULT_TREE, claims: scopedOwner})).rejects.toMatchObject({status: 403});
    await expect(previewMigrationGrantChange({documentId: current.treeId, target: {id: 'unknown/tree', version: '1.0.0'}, claims: {role: 'owner', scope: 'tree-wide', binding: {}}})).rejects.toMatchObject({status: 404});
    await pool.query('UPDATE document_trees SET template_id = $2, template_version = $3, template_manifest_hash = $4 WHERE document_id = $1', [current.treeId, 'other/tree', '1.0.0', 'invalid']);
    await expect(previewMigrationGrantChange({documentId: current.treeId, target: BUILT_IN_DEFAULT_TREE, claims: {role: 'owner', scope: 'tree-wide', binding: {}}})).rejects.toMatchObject({status: 409});
    await expect(approveMigrationGrantChange({documentId: current.treeId, baseVersion: 4, actor: owner, claims: {role: 'owner', scope: 'tree-wide', binding: {}}, bus: current.bus, target: BUILT_IN_DEFAULT_TREE, diffHash: '0'.repeat(64), approve: true})).rejects.toMatchObject({status: 409});
  });
});
