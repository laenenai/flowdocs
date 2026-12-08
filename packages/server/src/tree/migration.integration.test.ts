import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {signDevToken} from '../auth-dev.js';
import {internalOperationContext, verifyAccessToken} from '../auth-request.js';
import type {DocumentRole, TreeGrant} from '../auth-types.js';
import {createCommentThread} from '../comments-db.js';
import {env} from '../env.js';
import {createDocumentRecord, pool} from '../db.js';
import {insertVersionAt} from '../history-db.js';
import {createInitialState} from '../seed.js';
import {
  BUILT_IN_DEFAULT_TREE,
  DEFAULT_TREE_MANIFEST,
  ensureBuiltInTreeTemplates,
  OWNER_ONLY_MIGRATION_TREE,
} from '../templates/default-tree.js';
import {authorizeCollaborationConnection, buildCollaborationServerConfiguration, startCollaborationServer} from '../collab.js';
import {migrateLegacyTrees} from './migration.js';
import {loadTreeRows} from './tree-db.js';
import type {NodeAcl} from './types.js';

const run = randomUUID();
const service = internalOperationContext({id: 'service-account', name: 'Service'}).user;
const owner = {id: `owner-${run}`, name: 'Tree Owner'};
const treeIds: string[] = [];
const ALL = Object.fromEntries(
  Object.entries(DEFAULT_TREE_MANIFEST.acl).map(([role, value]) => [role, [...value.capabilities]]),
) as NodeAcl;

type Fixture = {
  treeId: string;
  rootId: string;
  childId: string;
  hiddenId: string;
  rootContentId: string;
  childContentId: string;
  hiddenContentId: string;
  restricted: boolean;
};

async function createLegacy(restricted = false): Promise<Fixture> {
  const treeId = randomUUID();
  const rootId = randomUUID();
  const childId = randomUUID();
  const hiddenId = randomUUID();
  const rootContentId = randomUUID();
  const childContentId = randomUUID();
  const hiddenContentId = randomUUID();
  treeIds.push(treeId);
  const nodes = [
    [rootId, null, 0, 'Root', rootContentId],
    [childId, rootId, 0, 'Restricted child', childContentId],
    [hiddenId, childId, 0, 'Hidden descendant', hiddenContentId],
  ] as const;
  await createDocumentRecord(treeId, 'default', `migration/${run}/${treeId}`, 'Legacy tree', createInitialState(), {createdBy: owner.id, createdByName: owner.name});
  await pool.query('INSERT INTO document_trees (document_id, tree_version) VALUES ($1, 4)', [treeId]);
  for (const [nodeId, parentId, position, label, contentId] of nodes) {
    await createDocumentRecord(contentId, 'default', `.flowdoc-tree/${treeId}/${nodeId}`, label, createInitialState(), {createdBy: owner.id, createdByName: owner.name});
    await insertVersionAt(contentId, owner, [owner], `${label} history`, createInitialState(), new Date());
    const acl = restricted && nodeId !== rootId
      ? {...ALL, viewer: [], editor: [], commenter: [], reviewer: [], contributor: ['read']}
      : {...ALL};
    await pool.query(
      `INSERT INTO document_nodes
        (id, document_id, parent_id, position, kind, label, content_document_id, acl)
       VALUES ($1, $2, $3, $4, 'section', $5, $6, $7::jsonb)`,
      [nodeId, treeId, parentId, position, label, contentId, JSON.stringify(acl)],
    );
  }
  return {treeId, rootId, childId, hiddenId, rootContentId, childContentId, hiddenContentId, restricted};
}

function grant(treeId: string, role: DocumentRole, extra: Partial<TreeGrant> = {}): TreeGrant {
  return {treeId, bucket: 'default', prefix: '', role, ...extra};
}

async function token(fixture: Fixture, documentId?: string, role: DocumentRole = 'viewer') {
  return signDevToken({
    bucket: 'default', prefix: '', role: 'owner', name: 'Content Owner',
    ...(documentId === undefined ? {} : {documentId}),
    treeGrants: [grant(fixture.treeId, role, role === 'viewer' ? {nodeRoles: {[fixture.hiddenId]: ['contributor']}} : {})],
  });
}

async function api() {
  const {default: express} = await import('express');
  void express;
  const app = createApi({closeConnections: vi.fn()} as never, {record: vi.fn()} as never);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve); server.once('error', reject);
  });
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function response(base: string, path: string, access: string, init: RequestInit = {}) {
  return fetch(`${base}${path}`, {
    ...init,
    headers: {authorization: `Bearer ${access}`, ...(init.headers ?? {})},
  });
}

beforeAll(async () => {
  if (TEST_DATABASE_URL) await ensureBuiltInTreeTemplates();
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    await pool.query('DELETE FROM document_tree_migration_evidence WHERE document_id = ANY($1::text[])', [treeIds]).catch(() => undefined);
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
    await pool.query(`DELETE FROM comment_events WHERE document_id IN (SELECT content_document_id FROM document_nodes WHERE document_id = ANY($1::text[]))`, [treeIds]).catch(() => undefined);
    await pool.query(`DELETE FROM comment_threads WHERE document_id IN (SELECT content_document_id FROM document_nodes WHERE document_id = ANY($1::text[]))`, [treeIds]).catch(() => undefined);
    await pool.query(`DELETE FROM document_versions WHERE document_id IN (SELECT content_document_id FROM document_nodes WHERE document_id = ANY($1::text[]))`, [treeIds]);
    await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM documents WHERE id = ANY($1::text[]) OR (bucket = $2 AND key LIKE ANY($3::text[]))', [treeIds, 'default', treeIds.map((id) => `.flowdoc-tree/${id}/%`)]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('non-widening legacy tree migration', () => {
  it('adopts an exactly equivalent default with stable graph/body/history and one audited migration version', async () => {
    const fixture = await createLegacy(false);
    const before = await pool.query<{updated_at: Date}>(
      'SELECT id, updated_at FROM documents WHERE id = ANY($1::text[]) ORDER BY id',
      [[fixture.rootContentId, fixture.childContentId, fixture.hiddenContentId]],
    );
    const historyBefore = await pool.query('SELECT count(*)::int AS count FROM document_versions WHERE document_id = ANY($1::text[])', [[fixture.rootContentId, fixture.childContentId, fixture.hiddenContentId]]);
    expect(await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).toMatchObject({equivalent: 1, failed: 0});

    const state = await pool.query(
      'SELECT tree_version, template_id, template_version, template_manifest_hash, migration_state, migration_diff_hash FROM document_trees WHERE document_id = $1',
      [fixture.treeId],
    );
    expect(state.rows[0]).toMatchObject({tree_version: '5', template_id: BUILT_IN_DEFAULT_TREE.id, migration_state: 'complete'});
    expect(state.rows[0]?.migration_diff_hash).toMatch(/^[0-9a-f]{64}$/);
    const rows = await loadTreeRows(fixture.treeId);
    expect(Object.fromEntries(rows.map((row) => [row.id, {
      parentId: row.parentId, position: row.position, label: row.label, contentDocumentId: row.contentDocumentId,
    }]))).toEqual({
      [fixture.rootId]: {parentId: null, position: 0, label: 'Root', contentDocumentId: fixture.rootContentId},
      [fixture.childId]: {parentId: fixture.rootId, position: 0, label: 'Restricted child', contentDocumentId: fixture.childContentId},
      [fixture.hiddenId]: {parentId: fixture.childId, position: 0, label: 'Hidden descendant', contentDocumentId: fixture.hiddenContentId},
    });
    expect(rows.every((row) => row.sectionTypeKey === 'document')).toBe(true);
    expect(rows.find((row) => row.id === fixture.rootId)?.placementKey).toBe('root');
    expect(rows.filter((row) => row.id !== fixture.rootId).every((row) => row.placementKey === null)).toBe(true);
    expect(rows.every((row) => row.content?.kind === 'document')).toBe(true);
    const after = await pool.query<{updated_at: Date}>(
      'SELECT id, updated_at FROM documents WHERE id = ANY($1::text[]) ORDER BY id',
      [[fixture.rootContentId, fixture.childContentId, fixture.hiddenContentId]],
    );
    expect(after.rows).toEqual(before.rows);
    const historyAfter = await pool.query('SELECT count(*)::int AS count FROM document_versions WHERE document_id = ANY($1::text[])', [[fixture.rootContentId, fixture.childContentId, fixture.hiddenContentId]]);
    expect(historyAfter.rows[0]).toEqual(historyBefore.rows[0]);
    const audit = await pool.query(
      `SELECT e.type, e.actor_id, e.payload, s.source, s.snapshot
         FROM document_tree_events e JOIN document_tree_snapshots s
           ON s.document_id = e.document_id AND s.tree_version = e.tree_version
        WHERE e.document_id = $1`,
      [fixture.treeId],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({type: 'tree.migration.applied', actor_id: service.id, source: 'migration'});
    expect(audit.rows[0]?.payload).toMatchObject({diffHash: state.rows[0]?.migration_diff_hash, target: {id: BUILT_IN_DEFAULT_TREE.id}});
    expect(JSON.stringify(audit.rows[0]?.payload)).not.toContain('content-');
    expect((await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).alreadyComplete).toBeGreaterThanOrEqual(1);
  });

  it('keeps every non-owner and foreign role out of hidden content over REST, SSE, and two collaboration configurations', async () => {
    const fixture = await createLegacy(true);
    const thread = await createCommentThread(fixture.hiddenContentId, {id: `thread-${run}`, quote: 'secret', body: 'secret comment', author: owner});
    const beforeMigration = await api();
    let learnedAsset: string;
    let learnedVariant: string;
    try {
      const legacyOwnerToken = await token(fixture, fixture.hiddenContentId, 'owner');
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
      const uploaded = await response(beforeMigration.base, `/api/documents/${fixture.hiddenContentId}/assets`, legacyOwnerToken, {
        method: 'POST', headers: {'content-type': 'image/png'}, body: png as unknown as BodyInit,
      });
      expect(uploaded.status).toBe(201);
      const payload = await uploaded.json() as {asset: {id: string; variants: Array<{name: string}>}};
      learnedAsset = payload.asset.id;
      learnedVariant = payload.asset.variants.at(-1)!.name;
    } finally {
      await beforeMigration.close();
    }
    const learnedVersion = (await pool.query<{id: number}>('SELECT id FROM document_versions WHERE document_id = $1 ORDER BY id LIMIT 1', [fixture.hiddenContentId])).rows[0]!.id;
    expect(await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).toMatchObject({ownerOnly: 1, failed: 0});
    const state = await pool.query('SELECT template_id, migration_state FROM document_trees WHERE document_id = $1', [fixture.treeId]);
    expect(state.rows[0]).toEqual({template_id: OWNER_ONLY_MIGRATION_TREE.id, migration_state: 'complete'});
    const servers = [await api(), await api()];
    try {
      const treeToken = await token(fixture);
      for (const server of servers) {
        const tree = await response(server.base, `/api/documents/${fixture.treeId}/tree`, treeToken);
        expect([200, 403, 404]).toContain(tree.status);
        const treeBody = await tree.text();
        expect(treeBody).not.toContain('Hidden descendant');
        expect(treeBody).not.toContain(fixture.hiddenContentId);
        if (tree.status === 200) expect(JSON.parse(treeBody)).toMatchObject({nodes: []});
        const replay = await response(server.base, `/api/events?documents=${fixture.treeId}&afterEventSeq=0`, treeToken);
        expect([200, 403, 404]).toContain(replay.status);
        await replay.body?.cancel();
      }
      const contentToken = await token(fixture, fixture.hiddenContentId);
      const paths = [
        `/api/documents/${fixture.hiddenContentId}`,
        `/api/documents/${fixture.hiddenContentId}/comments`,
        `/api/documents/${fixture.hiddenContentId}/assets/${learnedAsset}?variant=${learnedVariant}`,
        `/api/documents/${fixture.hiddenContentId}/comments/${thread.id}/replies`,
        `/api/documents/${fixture.hiddenContentId}/history`,
        `/api/documents/${fixture.hiddenContentId}/history/${learnedVersion}`,
        `/api/documents/${fixture.hiddenContentId}/requirements`,
        `/api/documents/${fixture.hiddenContentId}/markdown`,
        `/api/documents/${fixture.hiddenContentId}/export`,
        `/api/documents/${fixture.hiddenContentId}/blocks`,
      ];
      for (const server of servers) {
        for (const path of paths) {
          const result = await response(server.base, path, contentToken, path.includes('replies') ? {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({body: 'attack'})} : {});
          expect([403, 404], `${path}: ${result.status}`).toContain(result.status);
          expect(await result.text()).not.toContain('secret');
        }
        for (const path of [
          `/api/documents/${fixture.hiddenContentId}/submit`,
          `/api/documents/${fixture.hiddenContentId}/comments/${thread.id}/blocking`,
          `/api/documents/${fixture.hiddenContentId}/history/${learnedVersion}/restore`,
        ]) {
          const denied = await response(server.base, path, contentToken, {
            method: 'POST', headers: {'content-type': 'application/json'}, body: '{}',
          });
          expect([403, 404]).toContain(denied.status);
        }
        await expect(authorizeCollaborationConnection(fixture.hiddenContentId, contentToken, {readOnly: false})).rejects.toMatchObject({code: 'TreeForbidden'});
        const verified = await verifyAccessToken(contentToken);
        const context = {user: verified.actor, role: verified.role, access: verified};
        for (const configuration of [
          buildCollaborationServerConfiguration({record: vi.fn()} as never),
          buildCollaborationServerConfiguration({record: vi.fn()} as never),
        ]) {
          await expect(configuration.onLoadDocument!({documentName: fixture.hiddenContentId, context} as never)).rejects.toMatchObject({code: 'TreeForbidden'});
        }
      }
      const cachedLookup = await response(
        servers[0]!.base,
        `/api/buckets/default/documents/lookup?key=${encodeURIComponent(`.flowdoc-tree/${fixture.treeId}/${fixture.hiddenId}`)}`,
        treeToken,
      );
      expect(cachedLookup.status).toBe(404);
      const cachedCollection = await response(servers[0]!.base, '/api/buckets/default/documents', treeToken);
      expect(cachedCollection.status).toBe(200);
      const cachedBody = await cachedCollection.text();
      expect(cachedBody).not.toContain(fixture.hiddenContentId);
      expect(cachedBody).not.toContain('Hidden descendant');
      const foreignOwner = await signDevToken({bucket: 'default', documentId: fixture.hiddenContentId, role: 'owner', treeGrants: [grant(fixture.treeId, 'editor', {nodeRoles: {[fixture.hiddenId]: ['contributor']}})]});
      const direct = await response(servers[1]!.base, `/api/documents/${fixture.hiddenContentId}/markdown`, foreignOwner);
      expect(direct.status).toBe(403);
    } finally {
      for (const server of servers) await server.close();
    }
  });

  it('closes current tree content rooms on two live Hocuspocus instances through the migration fence', async () => {
    const previousPort = env.COLLAB_PORT;
    env.COLLAB_PORT = 0;
    const first = await startCollaborationServer({record: vi.fn()} as never);
    const second = await startCollaborationServer({record: vi.fn()} as never);
    const firstClose = vi.spyOn(first.hocuspocus, 'closeConnections');
    const secondClose = vi.spyOn(second.hocuspocus, 'closeConnections');
    const contentId = randomUUID();
    try {
      await pool.query("SELECT pg_notify('document_tree_migration_rooms', $1)", [JSON.stringify({contentDocumentIds: [contentId]})]);
      await vi.waitFor(() => {
        expect(firstClose).toHaveBeenCalledWith(contentId);
        expect(secondClose).toHaveBeenCalledWith(contentId);
      });
    } finally {
      await Promise.all([first.server.destroy(), second.server.destroy()]);
      env.COLLAB_PORT = previousPort;
    }
  });

  it('gates migration states with authentication/scope first and the required retry contract', async () => {
    const fixture = await createLegacy(true);
    const server = await api();
    try {
      for (const state of ['pending', 'running', 'failed']) {
        await pool.query('UPDATE document_trees SET migration_state = $2 WHERE document_id = $1', [fixture.treeId, state]);
        for (const id of [fixture.treeId, fixture.hiddenContentId]) {
          const access = await token(fixture, id === fixture.treeId ? undefined : id);
          const result = await response(server.base, `/api/documents/${id}${id === fixture.treeId ? '/tree' : ''}`, access);
          expect(result.status).toBe(503);
          expect(result.headers.get('retry-after')).toBe('30');
          expect(await result.json()).toMatchObject({code: 'TreeMigrationRequired'});
        }
      }
    } finally {
      await server.close();
    }
    expect(await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).toMatchObject({ownerOnly: 1, failed: 0});
  });

  it('marks malformed evidence unrepresentable without a pin and recovers only through explicit service repair', async () => {
    const fixture = await createLegacy(true);
    await pool.query(`UPDATE document_nodes SET acl = '{"viewer":"read"}'::jsonb WHERE document_id = $1 AND id = $2`, [fixture.treeId, fixture.childId]);
    const firstResult = await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId});
    expect(firstResult.unrepresentable).toBeGreaterThanOrEqual(1);
    const server = await api();
    try {
      const access = await token(fixture, fixture.hiddenContentId);
      expect((await pool.query('SELECT migration_state, template_id FROM document_trees WHERE document_id = $1', [fixture.treeId])).rows[0]).toEqual({migration_state: 'unrepresentable', template_id: null});
      const blocked = await response(server.base, `/api/documents/${fixture.hiddenContentId}`, access);
      const blockedBody = await blocked.text();
      expect(blocked.status, blockedBody).toBe(503);
      expect(blocked.headers.get('retry-after')).toBeNull();
      expect(blockedBody).not.toContain('principal');
      const retryWithoutRepair = await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId});
      expect(retryWithoutRepair.unrepresentable).toBe(1);
      await pool.query('UPDATE document_nodes SET acl = $2::jsonb WHERE document_id = $1 AND id = $3', [fixture.treeId, JSON.stringify(ALL), fixture.childId]);
      expect(await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).toMatchObject({ownerOnly: 1, failed: 0});
      const state = await pool.query('SELECT migration_state, template_id FROM document_trees WHERE document_id = $1', [fixture.treeId]);
      expect(state.rows[0]).toEqual({migration_state: 'complete', template_id: OWNER_ONLY_MIGRATION_TREE.id});
    } finally {
      await server.close();
    }
  });


  it('rolls back partial cutover writes, then retries failed or running rows idempotently', async () => {
    const fixture = await createLegacy(true);
    const trigger = `fail_migration_${run.replaceAll('-', '_')}`;
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'induced migration failure'; END; $$ LANGUAGE plpgsql`);
    await pool.query(`CREATE TRIGGER ${trigger}_on BEFORE UPDATE ON document_nodes FOR EACH ROW WHEN (NEW.document_id = '${fixture.treeId}') EXECUTE FUNCTION ${trigger}()`);
    try {
      expect((await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).failed).toBeGreaterThanOrEqual(1);
      const state = await pool.query('SELECT migration_state, template_id FROM document_trees WHERE document_id = $1', [fixture.treeId]);
      expect(state.rows[0]).toEqual({migration_state: 'failed', template_id: null});
      expect((await loadTreeRows(fixture.treeId))[0]?.placementKey).toBeNull();
      expect((await pool.query('SELECT 1 FROM document_tree_events WHERE document_id = $1', [fixture.treeId])).rows).toEqual([]);
    } finally {
      await pool.query(`DROP TRIGGER ${trigger}_on ON document_nodes`);
      await pool.query(`DROP FUNCTION ${trigger}()`);
    }
    expect(await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).toMatchObject({ownerOnly: 1, failed: 0});
    expect((await pool.query('SELECT 1 FROM document_tree_events WHERE document_id = $1', [fixture.treeId])).rows).toHaveLength(1);
  });

  it('requires an authenticated internal service actor before inspecting or changing trees', async () => {
    const fixture = await createLegacy(false);
    await expect(migrateLegacyTrees({actor: {...service}})).rejects.toThrow(/service/i);
    await expect(migrateLegacyTrees({actor: {id: 'service-account', name: 'forged'}})).rejects.toThrow(/service/i);
    expect((await pool.query('SELECT migration_state, template_id FROM document_trees WHERE document_id = $1', [fixture.treeId])).rows[0]).toEqual({migration_state: null, template_id: null});
  });
});
