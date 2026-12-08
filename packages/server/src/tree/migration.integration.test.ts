import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {execFile} from 'node:child_process';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {signDevToken} from '../auth-dev.js';
import {internalOperationContext, verifyAccessToken} from '../auth-request.js';
import type {DocumentRole, TreeGrant} from '../auth-types.js';
import {createCommentThread} from '../comments-db.js';
import {env} from '../env.js';
import {FLOWDOC_STAGING_KEY_PREFIX} from '../flowdoc/types.js';
import {createDocumentFromTemplate, createDocumentRecord, pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {buildTemplateState} from '../templates/instantiate.js';
import {assertDocumentTemplateManifest, type TemplateRecord} from '../templates/types.js';
import {insertVersionAt} from '../history-db.js';
import {createInitialState} from '../seed.js';
import {
  BUILT_IN_DEFAULT_TREE,
  DEFAULT_TREE_MANIFEST,
  ensureBuiltInTreeTemplates,
  OWNER_ONLY_MIGRATION_TREE,
} from '../templates/default-tree.js';
import {authorizeCollaborationConnection, buildCollaborationServerConfiguration, startCollaborationServer} from '../collab.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {createTreeEventHub} from './event-hub.js';
import {migrateLegacyTrees} from './migration.js';
import {
  LEGACY_MIGRATION_EVIDENCE_ALGORITHM,
  LEGACY_MIGRATION_EVIDENCE_AUDIENCE,
  LEGACY_MIGRATION_EVIDENCE_ISSUER,
  legacyMigrationEvidenceEnvelope,
} from './migration-policy.js';
import {loadFilteredTree, loadTreeEventFloor, loadTreeEventHead, loadTreeEvents, loadTreeRows} from './tree-db.js';
import type {NodeAcl} from './types.js';

const run = randomUUID();
const service = internalOperationContext({id: 'service-account', name: 'Service'}).user;
const owner = {id: `owner-${run}`, name: 'Tree Owner'};
const treeIds: string[] = [];
let nestedTemplate: TemplateRecord;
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
    let contentState = createInitialState();
    if (nodeId === hiddenId) {
      const built = buildTemplateState(assertDocumentTemplateManifest(nestedTemplate.manifest), 'en');
      contentState = built.state;
      await createDocumentFromTemplate({
        id: contentId, bucket: 'default', key: `.flowdoc-tree/${treeId}/${nodeId}`,
        title: label, state: contentState, template: nestedTemplate,
        sections: built.sections, blocks: built.blocks,
        createdBy: owner.id, createdByName: owner.name,
      });
    } else {
      await createDocumentRecord(contentId, 'default', `.flowdoc-tree/${treeId}/${nodeId}`, label, contentState, {createdBy: owner.id, createdByName: owner.name});
    }
    await insertVersionAt(contentId, owner, [owner], `${label} history`, contentState, new Date());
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
  const treeBus = new MemoryTreeEventBus();
  const treeHub = createTreeEventHub({
    bus: treeBus,
    loadEvents: loadTreeEvents,
    loadSnapshot: loadFilteredTree,
    loadHeadEventSeq: loadTreeEventHead,
    loadRetentionFloor: loadTreeEventFloor,
    catchUpIntervalMs: 60_000,
  });
  await treeHub.start();
  const app = createApi({closeConnections: vi.fn()} as never, {
    record: vi.fn(), recordCreated: vi.fn(), recordSnapshot: vi.fn(), flush: vi.fn(),
  } as never, {treeBus, treeHub});
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve); server.once('error', reject);
  });
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      await treeHub.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

async function response(base: string, path: string, access: string, init: RequestInit = {}) {
  return fetch(`${base}${path}`, {
    ...init,
    headers: {authorization: `Bearer ${access}`, ...(init.headers ?? {})},
  });
}

async function readCompletedReplay(base: string, treeId: string, access: string): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_000);
  const floor = await loadTreeEventFloor([treeId]);
  const replay = await fetch(`${base}/api/events?documents=${treeId}&afterEventSeq=${Math.max(0, floor - 1)}`, {
    headers: {authorization: `Bearer ${access}`},
    signal: controller.signal,
  });
  if (replay.status !== 200) throw new Error(`Replay failed: ${replay.status} ${await replay.text()}`);
  if (replay.body === null) throw new Error('Missing replay stream');
  const reader = replay.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (!text.includes(': ready')) {
      const next = await reader.read();
      if (next.done) break;
      text += decoder.decode(next.value, {stream: true});
    }
    expect(text).toContain(': ready');
    await reader.cancel();
    return text;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await ensureBuiltInTreeTemplates();
  nestedTemplate = await publishTemplate({
    manifest: {
      schema: 1, id: `test/migration-hidden-${run}`, version: '1.0.0',
      defaultLocale: 'en', label: 'Hidden exportable content',
      approval: {mode: 'single', role: 'reviewer'},
      blocks: [{key: 'body', type: 'paragraph', label: 'Body', required: true, instructions: 'Hidden evidence'}],
      checks: [],
    },
    scope: 'deployment',
  });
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
    await pool.query('DELETE FROM templates WHERE template_id = $1', [`test/migration-hidden-${run}`]);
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
    let archive: Buffer;
    const stagingId = randomUUID();
    const stagingKey = `${FLOWDOC_STAGING_KEY_PREFIX}${run}`;
    await createDocumentRecord(stagingId, 'default', stagingKey, 'Hidden import staging', createInitialState());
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
      const exported = await response(beforeMigration.base, `/api/documents/${fixture.hiddenContentId}/export?profile=archive`, legacyOwnerToken);
      expect(exported.status).toBe(200);
      archive = Buffer.from(await exported.arrayBuffer());
    } finally {
      await beforeMigration.close();
    }
    await pool.query(
      `INSERT INTO document_tree_events
        (id, document_id, tree_version, type, node_id, position, payload, actor_id, actor_name)
       VALUES ($1, $2, 4, 'tree.node.visibility', $3, 9, $4::jsonb, $5, $6)`,
      [randomUUID(), fixture.treeId, fixture.hiddenId, JSON.stringify({
        type: 'tree.node.visibility', treeVersion: 4, nodeId: fixture.hiddenId,
        position: 9, label: 'Hidden descendant', at: new Date().toISOString(),
      }), owner.id, owner.name],
    );
    const learnedVersion = (await pool.query<{id: number}>('SELECT id FROM document_versions WHERE document_id = $1 ORDER BY id LIMIT 1', [fixture.hiddenContentId])).rows[0]!.id;
    expect(await migrateLegacyTrees({actor: service, retryUnrepresentableTreeId: fixture.treeId})).toMatchObject({ownerOnly: 1, failed: 0});
    const state = await pool.query('SELECT template_id, migration_state, migration_diff_hash FROM document_trees WHERE document_id = $1', [fixture.treeId]);
    expect(state.rows[0]).toMatchObject({template_id: OWNER_ONLY_MIGRATION_TREE.id, migration_state: 'complete'});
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
        const replayText = await readCompletedReplay(server.base, fixture.treeId, treeToken);
        expect(replayText).toContain('tree.snapshot');
        expect(replayText).toContain('"nodes":[]');
        expect(replayText).not.toContain('treeVersion');
        for (const forbidden of [
          'tree.migration.applied', 'tree.migration.grants.approved', 'diffHash',
          state.rows[0]!.migration_diff_hash as string,
          fixture.hiddenId, fixture.hiddenContentId, 'Hidden descendant', 'secret-diff',
        ]) {
          expect(replayText).not.toContain(forbidden);
        }
        const ownerReplay = await readCompletedReplay(server.base, fixture.treeId, await token(fixture, undefined, 'owner'));
        expect(ownerReplay).toContain('tree.migration.applied');
        expect(ownerReplay).toContain(state.rows[0]!.migration_diff_hash);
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
      const importBody = new FormData();
      importBody.append('file', new Blob([archive as unknown as BlobPart], {type: 'application/zip'}), 'restricted.zip');
      importBody.append('key', `.flowdoc-tree/${fixture.treeId}/${fixture.hiddenId}/import`);
      importBody.append('title', 'Forbidden hidden import');
      const imported = await response(servers[0]!.base, '/api/buckets/default/documents/import', treeToken, {method: 'POST', body: importBody});
      expect([403, 404, 409]).toContain(imported.status);
      expect(await imported.text()).not.toContain('Hidden descendant');
      const stagingToken = await signDevToken({bucket: 'default', documentId: stagingId, role: 'owner', treeGrants: [grant(fixture.treeId, 'viewer')]});
      const stagingDirect = await response(servers[0]!.base, `/api/documents/${stagingId}`, stagingToken);
      expect(stagingDirect.status).toBe(404);
      const stagingByKey = await response(servers[1]!.base, `/api/buckets/default/documents/lookup?key=${encodeURIComponent(stagingKey)}`, treeToken);
      expect(stagingByKey.status).toBe(404);
      const foreignOwner = await signDevToken({bucket: 'default', documentId: fixture.hiddenContentId, role: 'owner', treeGrants: [grant(fixture.treeId, 'editor', {nodeRoles: {[fixture.hiddenId]: ['contributor']}})]});
      const direct = await response(servers[1]!.base, `/api/documents/${fixture.hiddenContentId}/markdown`, foreignOwner);
      expect(direct.status).toBe(403);
    } finally {
      for (const server of servers) await server.close();
      await pool.query('DELETE FROM documents WHERE id = $1 OR (bucket = $2 AND key = $3)', [stagingId, 'default', `.flowdoc-tree/${fixture.treeId}/${fixture.hiddenId}/import`]);
    }
  });

  it('allows grant preview and approval after the signed transport envelope expires', async () => {
    const fixture = await createLegacy(true);
    const {privateKey, publicKey} = generateKeyPairSync('ed25519');
    const previousKey = process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY;
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = publicKey.export({type: 'spki', format: 'pem'}).toString();
    const unsigned = {
      issuer: LEGACY_MIGRATION_EVIDENCE_ISSUER,
      audience: LEGACY_MIGRATION_EVIDENCE_AUDIENCE,
      algorithm: LEGACY_MIGRATION_EVIDENCE_ALGORITHM,
      expiresAt: Math.floor(Date.now() / 1000) + 120,
      assignments: [{principalId: `actor-${run}`, role: 'viewer' as const, nodeRoles: {[fixture.hiddenId]: ['contributor']}}],
    };
    const externalEvidence = {
      ...unsigned,
      signature: sign(null, Buffer.from(legacyMigrationEvidenceEnvelope(unsigned)), privateKey).toString('base64url'),
    };
    expect(await migrateLegacyTrees({
      actor: service,
      retryUnrepresentableTreeId: fixture.treeId,
      externalEvidenceByTree: new Map([[fixture.treeId, externalEvidence]]),
    })).toMatchObject({ownerOnly: 1, failed: 0});
    const server = await api();
    const ownerToken = await token(fixture, undefined, 'owner');
    const clock = vi.spyOn(Date, 'now').mockReturnValue((unsigned.expiresAt + 120) * 1000);
    process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = '';
    try {
      const path = `/api/documents/${fixture.treeId}/tree/migration/grants`;
      const previewResponse = await response(server.base, `${path}/preview`, ownerToken, {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify({target: BUILT_IN_DEFAULT_TREE}),
      });
      const previewText = await previewResponse.text();
      expect(previewResponse.status, previewText).toBe(200);
      const preview = JSON.parse(previewText) as {diffHash: string};
      const approved = await response(server.base, `${path}/approve`, ownerToken, {
        method: 'POST', headers: {'content-type': 'application/json', 'if-match': '"tree-5"'},
        body: JSON.stringify({target: BUILT_IN_DEFAULT_TREE, diffHash: preview.diffHash, approve: true}),
      });
      expect(approved.status, await approved.text()).toBe(200);
      expect((await pool.query('SELECT template_id FROM document_trees WHERE document_id = $1', [fixture.treeId])).rows[0]).toEqual({template_id: BUILT_IN_DEFAULT_TREE.id});
    } finally {
      clock.mockRestore();
      process.env.FLOWDOC_MIGRATION_EVIDENCE_PUBLIC_KEY = previousKey;
      await server.close();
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

  it('exits nonzero from the operational CLI when a selected tree is unrepresentable', async () => {
    const fixture = await createLegacy(true);
    await pool.query(`UPDATE document_nodes SET acl = '{"viewer":"read"}'::jsonb WHERE document_id = $1 AND id = $2`, [fixture.treeId, fixture.childId]);
    const tsx = new URL('../../../../node_modules/.bin/tsx', import.meta.url).pathname;
    const script = new URL('../../../../scripts/migrate-tree-templates.ts', import.meta.url).pathname;
    const result = await new Promise<{code: number; stdout: string}>((resolve) => {
      execFile(tsx, [script, '--retry-unrepresentable', fixture.treeId], {
        env: {...process.env, DATABASE_URL: TEST_DATABASE_URL!, AUTH_MODE: 'dev'},
      }, (error, stdout) => resolve({
        code: (error as {code?: number} | null)?.code ?? 0,
        stdout,
      }));
    });
    expect(result.stdout).toContain('"unrepresentable":1');
    expect(result.code).toBe(1);
  });

  it('requires an authenticated internal service actor before inspecting or changing trees', async () => {
    const fixture = await createLegacy(false);
    await expect(migrateLegacyTrees({actor: {...service}})).rejects.toThrow(/service/i);
    await expect(migrateLegacyTrees({actor: {id: 'service-account', name: 'forged'}})).rejects.toThrow(/service/i);
    expect((await pool.query('SELECT migration_state, template_id FROM document_trees WHERE document_id = $1', [fixture.treeId])).rows[0]).toEqual({migration_state: null, template_id: null});
  });
});
