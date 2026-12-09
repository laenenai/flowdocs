import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import '../test-auth-setup.test-helpers.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import type http from 'node:http';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createApi} from '../api.js';
import {mintTestToken} from '../test-auth.test-helpers.js';
import type {DocumentRole, TreeGrant} from '../auth-types.js';
import {createDocumentRecord, pool} from '../db.js';
import {createInitialState} from '../seed.js';
import {publishTemplate} from '../templates/db.js';
import {parseTreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {loadTreeRows} from './tree-db.js';

const run = randomUUID();
const owner = {id: 'move-owner', name: 'Move Owner'};
const treeIds: string[] = [];
const ordinaryIds: string[] = [];
const closeConnections = vi.fn();
const historyRecord = vi.fn();
const historyRecordCreated = vi.fn();
const historyRecordSnapshot = vi.fn();
let template: TemplateRecord;
let server: http.Server;
let baseUrl = '';

function manifest() {
  return parseTreeTemplateManifest({
    schema: 1, kind: 'tree', id: `test/move-policy-${run}`, version: '1.0.0',
    defaultLocale: 'en', label: 'Move policy',
    acl: {
      owner: {label: 'Owner', capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']},
      viewer: {label: 'Viewer', capabilities: ['read']},
      editor: {label: 'Editor', capabilities: ['read', 'comment', 'edit']},
    },
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'none', minChildren: 0,
      maxChildren: null, renamable: true, movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: 'Document', content: {kind: 'document'}, blocks: [], checks: [], review: 'none'}},
    tree: {root: {
      key: 'root', type: 'document', label: 'Root', children: [],
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'none',
        minChildren: 0, maxChildren: null, renamable: true,
        movable: {reorder: false, reparent: false},
      },
    }},
  });
}

async function token(role: DocumentRole, treeGrants?: TreeGrant[], prefix = '') {
  return mintTestToken({bucket: 'default', prefix, role, treeGrants});
}

async function request(path: string, access: string, body?: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {authorization: `Bearer ${access}`, 'content-type': 'application/json'},
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
}

async function fixture() {
  const treeId = randomUUID();
  treeIds.push(treeId);
  await instantiateTree({
    id: treeId, bucket: 'default', key: `move-policy/${run}/${treeId}`,
    title: 'No generic moves', owner, actor: owner, template,
    bus: new MemoryTreeEventBus(),
  });
  const root = (await loadTreeRows(treeId))[0]!;
  return {treeId, nodeId: root.id, contentId: root.contentDocumentId!};
}

function grant(treeId: string, role: DocumentRole, extra: Partial<TreeGrant> = {}): TreeGrant {
  return {treeId, bucket: 'default', prefix: '', role, ...extra};
}

async function move(id: string, access: string, key = `moved/${run}/${randomUUID()}`) {
  return request(`/api/documents/${id}/move`, access, {key});
}

async function captureMoveState(id: string, treeId?: string) {
  const state = await pool.query<{
    key: string; bucket: string; updated_at: Date; tree_version: number | null;
    moves: number; versions: number; events: number; snapshots: number;
    markers: number; bond_count: number;
  }>(
    `SELECT d.key, d.bucket, d.updated_at,
       (SELECT tree_version FROM document_trees WHERE document_id = $2) AS tree_version,
       (SELECT count(*)::int FROM document_moves WHERE document_id = d.id) AS moves,
       (SELECT count(*)::int FROM document_versions WHERE document_id = d.id) AS versions,
       (SELECT count(*)::int FROM document_tree_events WHERE document_id = $2) AS events,
       (SELECT count(*)::int FROM document_tree_snapshots WHERE document_id = $2) AS snapshots,
       (SELECT count(*)::int FROM document_tree_content WHERE content_document_id = d.id) AS markers,
       (SELECT count(*)::int FROM document_nodes WHERE content_document_id = d.id) AS bond_count
     FROM documents d WHERE d.id = $1`,
    [id, treeId ?? null],
  );
  return state.rows[0]!;
}

async function readRejectedMoveState(id: string, response: Response, code: string, status: number) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({code});
  return captureMoveState(id);
}

async function assertNoDestinationAuthority(
  sourceId: string,
  treeId: string,
  destination: string,
): Promise<void> {
  const destinationAccess = await token('owner', [grant(treeId, 'owner')]);
  const lookup = await request(
    `/api/buckets/default/documents/lookup?key=${encodeURIComponent(destination)}`,
    destinationAccess,
  );
  expect(lookup.status).toBe(404);
  const slash = destination.lastIndexOf('/');
  const reconnectToken = await mintTestToken({
    bucket: 'default', prefix: slash === -1 ? '' : destination.slice(0, slash + 1),
    documentId: sourceId, role: 'owner', treeGrants: [grant(treeId, 'owner')],
  });
  const {authorizeCollaborationConnection} = await import('../collab.js');
  await expect(authorizeCollaborationConnection(
    sourceId, reconnectToken, {readOnly: false},
  )).rejects.toThrow('Document not found');
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  template = await publishTemplate({manifest: manifest(), scope: 'deployment'});
  const app = createApi(
    {closeConnections} as never,
    {
      record: historyRecord, recordCreated: historyRecordCreated,
      recordSnapshot: historyRecordSnapshot,
    } as never,
  );
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (TEST_DATABASE_URL) {
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query(
      `DELETE FROM documents WHERE id = ANY($1::text[]) OR id = ANY($2::text[])
        OR (bucket = 'default' AND key LIKE ANY($3::text[]))`,
      [treeIds, ordinaryIds, treeIds.map((id) => `.flowdoc-tree/${id}/%`)],
    );
    await pool.query('DELETE FROM templates WHERE template_id = $1', [`test/move-policy-${run}`]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('generic document move prohibition', () => {
  it('returns the exact role-dependent outcomes with no mutation or room close', async () => {
    const current = await fixture();
    const historyBefore = await pool.query<{count: number}>(
      'SELECT count(*)::int AS count FROM document_tree_events WHERE document_id = $1',
      [current.treeId],
    );
    const firstDestination = `before/${run}/${randomUUID()}`;
    const before = await readRejectedMoveState(
      current.contentId,
      await move(current.contentId, await token('owner', [grant(current.treeId, 'viewer')]), firstDestination),
      'TreeForbidden', 403,
    );
    await assertNoDestinationAuthority(current.contentId, current.treeId, firstDestination);

    for (const [grants, code, status] of [
      [[grant(current.treeId, 'editor', {nodeId: current.nodeId, documentId: current.contentId})], 'TreeForbidden', 403],
      [undefined, 'TreeForbidden', 403],
      [[grant(current.treeId, 'owner', {prefix: 'wrong/'})], 'TreeForbidden', 403],
      [[grant(current.treeId, 'owner')], 'TreeContentMoveNotSupported', 409],
    ] as const) {
      const destination = `moved/${run}/${randomUUID()}`;
      const response = await move(current.contentId, await token('owner', grants as TreeGrant[] | undefined), destination);
      const after = await readRejectedMoveState(current.contentId, response, code, status);
      expect(after).toMatchObject({key: before.key, bucket: before.bucket, moves: 0, versions: before.versions, events: before.events});
      expect(after.updated_at).toEqual(before.updated_at);
      await assertNoDestinationAuthority(current.contentId, current.treeId, destination);
    }

    for (const grants of [
      [grant(current.treeId, 'viewer')],
      [grant(current.treeId, 'editor', {nodeId: current.nodeId, documentId: current.contentId})],
      [grant(current.treeId, 'owner', {prefix: 'wrong/'})],
      undefined,
    ] as const) {
      const response = await move(
        current.treeId,
        await token('owner', grants as TreeGrant[] | undefined),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({code: 'TreeForbidden'});
    }
    const containerDestination = `moved/${run}/${randomUUID()}`;
    const containerBefore = await captureMoveState(current.treeId, current.treeId);
    const containerOwner = await move(
      current.treeId,
      await token('owner', [grant(current.treeId, 'owner')]),
      containerDestination,
    );
    expect(containerOwner.status).toBe(409);
    expect(await containerOwner.json()).toMatchObject({code: 'TreeContainerMoveNotSupported'});
    expect(await captureMoveState(current.treeId, current.treeId)).toEqual(containerBefore);
    await assertNoDestinationAuthority(current.treeId, current.treeId, containerDestination);
    await expect(pool.query(
      'SELECT count(*)::int AS count FROM document_tree_events WHERE document_id = $1',
      [current.treeId],
    )).resolves.toMatchObject({rows: [{count: historyBefore.rows[0]!.count}]});

    const listingPath = `/api/buckets/default/documents?prefix=${encodeURIComponent(`move-policy/${run}/${current.treeId}`)}`;
    // The gallery listing token is bucket/prefix-scoped and carries no
    // per-tree grant. It may still list the pinned tree's summary.
    const withoutGrant = await request(listingPath, await token('owner'));
    expect(withoutGrant.status).toBe(200);
    const summaryOnly = await withoutGrant.json() as {
      documents: Array<{id: string; title: string; nodes?: unknown}>;
    };
    expect(summaryOnly.documents.map((document) => document.id)).toEqual([
      current.treeId,
    ]);
    expect(summaryOnly.documents[0]!.title).toBe('No generic moves');
    expect(summaryOnly.documents[0]).not.toHaveProperty('nodes');
    expect(summaryOnly.documents.some((document) => document.id === current.contentId)).toBe(false);

    // A token scoped to a section cannot use its bucket role to list the tree.
    const sectionScoped = await request(
      listingPath,
      await token('owner', [
        grant(current.treeId, 'viewer', {
          nodeId: current.nodeId,
          documentId: current.contentId,
        }),
      ]),
    );
    expect(sectionScoped.status).toBe(200);
    expect(await sectionScoped.json()).toMatchObject({documents: []});

    // A token whose prefix is outside the requested tree cannot list it.
    const outOfScope = await request(
      listingPath,
      await token('owner', undefined, 'other-prefix/'),
    );
    expect(outOfScope.status).toBe(403);

    const withRootRead = await request(
      listingPath,
      await token('owner', [grant(current.treeId, 'viewer')]),
    );
    expect(withRootRead.status).toBe(200);
    const listed = await withRootRead.json() as {documents: Array<{id: string}>};
    expect(listed.documents.map((document) => document.id)).toEqual([current.treeId]);
    expect(listed.documents.some((document) => document.id === current.contentId)).toBe(false);
    await expect(pool.query(
      "SELECT count(*)::int AS count FROM documents WHERE key LIKE $1",
      [`moved/${run}/%`],
    )).resolves.toMatchObject({rows: [{count: 0}]});
    expect(closeConnections).not.toHaveBeenCalled();
    expect(historyRecord).not.toHaveBeenCalled();
    expect(historyRecordCreated).not.toHaveBeenCalled();
    expect(historyRecordSnapshot).not.toHaveBeenCalled();
  });

  it('prohibits retained content and reserved namespace entry/lookup', async () => {
    const current = await fixture();
    await pool.query(
      `UPDATE document_nodes SET content_document_id = NULL,
        content = '{"kind":"host","hostType":"tasks","hostConfig":{}}'::jsonb
       WHERE document_id = $1`,
      [current.treeId],
    );
    closeConnections.mockClear();
    const retainedDestination = `retained-target/${run}/${randomUUID()}`;
    const retainedBefore = await captureMoveState(current.contentId, current.treeId);
    const retained = await move(
      current.contentId,
      await token('owner', [grant(current.treeId, 'owner')]),
      retainedDestination,
    );
    expect(retained.status).toBe(409);
    expect(await retained.json()).toMatchObject({code: 'TreeContentMoveNotSupported'});
    expect(await captureMoveState(current.contentId, current.treeId)).toEqual(retainedBefore);
    await assertNoDestinationAuthority(current.contentId, current.treeId, retainedDestination);
    expect(closeConnections).not.toHaveBeenCalled();
    expect(historyRecord).not.toHaveBeenCalled();
    expect(historyRecordSnapshot).not.toHaveBeenCalled();

    const reserved = `.flowdoc-tree/${randomUUID()}/${randomUUID()}`;
    const create = await request('/api/buckets/default/documents', await token('owner'), {
      title: 'Reserved', key: reserved,
    });
    expect(create.status).toBe(409);
    expect(await create.json()).toMatchObject({code: 'TreeNamespaceReserved'});
    const lookup = await request(
      `/api/buckets/default/documents/lookup?key=${encodeURIComponent(current.contentId ? `.flowdoc-tree/${current.treeId}/${current.nodeId}` : reserved)}`,
      await token('owner'),
    );
    expect(lookup.status).toBe(404);
  });

  it('keeps ordinary scoped moves working', async () => {
    const id = randomUUID();
    ordinaryIds.push(id);
    await createDocumentRecord(id, 'default', `ordinary/${run}/${id}`, 'Ordinary', createInitialState());
    closeConnections.mockClear();
    const reservedDestination = `.flowdoc-tree/${randomUUID()}/${randomUUID()}`;
    const reservedBefore = await captureMoveState(id);
    const reservedMove = await move(id, await token('owner'), reservedDestination);
    expect(reservedMove.status).toBe(409);
    expect(await reservedMove.json()).toMatchObject({code: 'TreeNamespaceReserved'});
    expect(await captureMoveState(id)).toEqual(reservedBefore);
    expect(closeConnections).not.toHaveBeenCalled();

    const destination = `ordinary-moved/${run}/${id}`;
    const response = await move(id, await token('owner', undefined, `ordinary/`), destination);
    // The destination is outside this deliberately narrow source token.
    expect(response.status).toBe(403);
    const allowed = await move(id, await token('owner'), destination);
    expect(allowed.status).toBe(200);
    expect(closeConnections).toHaveBeenCalledExactlyOnceWith(id);
  });
});
