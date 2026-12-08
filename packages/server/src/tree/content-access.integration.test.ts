import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {requireDocumentAccess, type AccessClaims, type DocumentRole} from '../auth.js';
import {createCommentThread} from '../comments-db.js';
import {requireBlockAccess, requireThreadAccess} from '../templates/access.js';
import {pool} from '../db.js';
import {publishTemplate} from '../templates/db.js';
import {parseTreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TemplateRecord} from '../templates/types.js';
import type {TreeGrant} from '../auth-types.js';
import {
  authorizeCurrentTreeContent,
  requireTreeContentAccess,
} from './content-access.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {instantiateTree} from './instantiate.js';
import {loadTreeRows} from './tree-db.js';

const run = randomUUID();
const owner = {id: 'content-owner', name: 'Content Owner'};
const treeIds: string[] = [];
let template: TemplateRecord;
let nestedTemplate: TemplateRecord;

function manifest() {
  return parseTreeTemplateManifest({
    schema: 3,
    kind: 'tree',
    id: `test/content-access-${run}`,
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Content access',
    acl: {
      owner: {label: 'Owner', capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']},
      viewer: {label: 'Viewer', capabilities: ['read']},
      editor: {label: 'Editor', capabilities: ['read', 'edit']},
      commenter: {label: 'Commenter', capabilities: ['read', 'comment']},
      reviewer: {label: 'Reviewer', capabilities: ['read', 'comment', 'review']},
    },
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'none',
      minChildren: 0, maxChildren: null, renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: 'Document', content: {
      kind: 'document', template: {id: nestedTemplate.templateId, version: nestedTemplate.version},
    }}},
    tree: {root: {
      key: 'root', type: 'document', label: 'Root',
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'none',
        minChildren: 0, maxChildren: null, renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [{
        key: 'child', type: 'document', label: 'Child',
        authoring: {presence: 'required'}, children: [],
      }],
    }},
  });
}

async function fixture() {
  const treeId = randomUUID();
  treeIds.push(treeId);
  await instantiateTree({
    id: treeId, bucket: 'default', key: `content-access/${run}/${treeId}`,
    title: 'Protected tree', owner, actor: owner, template,
    bus: new MemoryTreeEventBus(),
  });
  const rows = await loadTreeRows(treeId);
  const documents = rows.map((row) => ({
    nodeId: row.id,
    documentId: row.contentDocumentId!,
  }));
  const location = await pool.query<{id: string; bucket: string; key: string}>(
    'SELECT id, bucket, key FROM documents WHERE id = $1',
    [documents[0]!.documentId],
  );
  return {treeId, rows, documents, location: location.rows[0]!};
}

function grant(treeId: string, role: DocumentRole, binding: Partial<TreeGrant> = {}): TreeGrant {
  return {treeId, bucket: 'default', prefix: '', role, ...binding};
}

function claims(
  documentId: string,
  role: DocumentRole,
  treeGrants?: TreeGrant[],
): AccessClaims {
  return {
    actor: {id: 'caller', name: 'Caller'}, bucket: 'default', prefix: '',
    documentId, role, expiresAt: Date.now() + 60_000,
    ...(treeGrants === undefined ? {} : {treeGrants}),
  };
}

async function rejected(promise: Promise<unknown>, code = 'TreeForbidden') {
  await expect(promise).rejects.toMatchObject({status: 403, code});
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  nestedTemplate = await publishTemplate({
    manifest: {
      schema: 1, id: `test/content-nested-${run}`, version: '1.0.0',
      defaultLocale: 'en', label: 'Nested content',
      approval: {mode: 'single', role: 'reviewer'},
      blocks: [{
        key: 'body', type: 'paragraph', label: 'Body', required: true,
        instructions: 'Protected body',
      }],
      checks: [],
    },
    scope: 'deployment',
  });
  template = await publishTemplate({manifest: manifest(), scope: 'deployment'});
});

afterAll(async () => {
  if (TEST_DATABASE_URL) {
    await pool.query('DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_nodes WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query('DELETE FROM document_trees WHERE document_id = ANY($1::text[])', [treeIds]);
    await pool.query(
      `DELETE FROM documents WHERE id = ANY($1::text[])
         OR (bucket = 'default' AND key LIKE ANY($2::text[]))`,
      [treeIds, treeIds.map((id) => `.flowdoc-tree/${id}/%`)],
    ).catch(() => undefined);
    await pool.query('DELETE FROM templates WHERE template_id = ANY($1::text[])', [[
      `test/content-access-${run}`, `test/content-nested-${run}`,
    ]]);
  }
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('central tree content authorization', () => {
  it('intersects document ownership with tree ACL instead of inferring tree ownership', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const access = claims(target.documentId, 'owner', [grant(current.treeId, 'viewer')]);

    const read = await authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'read',
    });
    expect(read).toMatchObject({
      treeId: current.treeId,
      treeClaims: {role: 'viewer', scope: 'tree-wide'},
    });
    expect(read?.capabilities.has('read')).toBe(true);
    await rejected(authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'write',
    }));
    await rejected(authorizeCurrentTreeContent({
      claims: claims(target.documentId, 'owner'), documentId: target.documentId,
      location: current.location, capability: 'read',
    }));
  });

  it('selects exactly the current section binding and never a sibling', async () => {
    const current = await fixture();
    const [target, sibling] = current.documents;
    const scoped = grant(current.treeId, 'editor', {
      nodeId: target!.nodeId, documentId: target!.documentId,
    });
    const firstLocation = await pool.query<{id: string; bucket: string; key: string}>(
      'SELECT id, bucket, key FROM documents WHERE id = $1', [target!.documentId],
    );
    const result = await authorizeCurrentTreeContent({
      claims: claims(target!.documentId, 'editor', [scoped]),
      documentId: target!.documentId, location: firstLocation.rows[0]!, capability: 'write',
    });
    expect(result?.treeClaims).toMatchObject({
      scope: 'section', binding: {nodeId: target!.nodeId, documentId: target!.documentId},
    });
    expect(result?.capabilities.has('edit')).toBe(true);

    const siblingLocation = await pool.query<{id: string; bucket: string; key: string}>(
      'SELECT id, bucket, key FROM documents WHERE id = $1', [sibling!.documentId],
    );
    await rejected(authorizeCurrentTreeContent({
      claims: claims(sibling!.documentId, 'owner', [scoped]),
      documentId: sibling!.documentId, location: siblingLocation.rows[0]!, capability: 'read',
    }));
  });

  it('denies detached retained content and incomplete migration state', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const access = claims(target.documentId, 'owner', [grant(current.treeId, 'owner')]);
    await pool.query(
      `UPDATE document_nodes SET content_document_id = NULL,
         content = '{"kind":"host","hostType":"tasks","hostConfig":{}}'::jsonb
       WHERE document_id = $1 AND id = $2`,
      [current.treeId, target.nodeId],
    );
    await rejected(authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'read',
    }));

    const second = await fixture();
    const secondTarget = second.documents[0]!;
    await pool.query(
      "UPDATE document_trees SET migration_state = 'running' WHERE document_id = $1",
      [second.treeId],
    );
    await expect(authorizeCurrentTreeContent({
      claims: claims(secondTarget.documentId, 'owner', [grant(second.treeId, 'owner')]),
      documentId: secondTarget.documentId,
      location: (await pool.query<{id: string; bucket: string; key: string}>(
        'SELECT id, bucket, key FROM documents WHERE id = $1', [secondTarget.documentId],
      )).rows[0]!,
      capability: 'read',
    })).rejects.toMatchObject({status: 503, code: 'TreeMigrationRequired'});
  });

  it('fails closed across a detach race and a tombstoned direct id', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const access = claims(target.documentId, 'owner', [grant(current.treeId, 'owner')]);
    const attempted = authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'write',
    });
    const detached = pool.query(
      `UPDATE document_nodes SET content_document_id = NULL,
         content = '{"kind":"host","hostType":"tasks","hostConfig":{}}'::jsonb
       WHERE document_id = $1 AND id = $2`,
      [current.treeId, target.nodeId],
    );
    const [racingAuthorization] = await Promise.allSettled([attempted, detached]);
    await detached;
    if (racingAuthorization.status === 'fulfilled') {
      expect(racingAuthorization.value).toMatchObject({treeId: current.treeId});
    } else {
      expect(racingAuthorization.reason).toMatchObject({status: 403, code: 'TreeForbidden'});
    }
    await rejected(authorizeCurrentTreeContent({
      claims: access, documentId: target.documentId, location: current.location,
      capability: 'read',
    }));

    const tombstoneFixture = await fixture();
    const tombstoned = tombstoneFixture.documents[0]!;
    const {signDevToken} = await import('../auth-dev.js');
    const token = await signDevToken({
      bucket: 'default', documentId: tombstoned.documentId, role: 'owner',
      treeGrants: [grant(tombstoneFixture.treeId, 'owner')],
    });
    await pool.query(
      `UPDATE document_nodes SET content_document_id = NULL,
        content = '{"kind":"host","hostType":"tasks","hostConfig":{}}'::jsonb
       WHERE document_id = $1 AND id = $2`,
      [tombstoneFixture.treeId, tombstoned.nodeId],
    );
    await pool.query('DELETE FROM document_tree_content WHERE content_document_id = $1', [tombstoned.documentId]);
    await pool.query('DELETE FROM documents WHERE id = $1', [tombstoned.documentId]);
    await expect(requireTreeContentAccess(
      {headers: {authorization: `Bearer ${token}`}} as never,
      tombstoned.documentId, 'read',
    )).rejects.toMatchObject({status: 404, code: 'NoSuchKey'});
  });

  it('forces Hocuspocus read-only when document write meets a tree edit denial', async () => {
    const {authorizeCollaborationConnection} = await import('../collab.js');
    const {signDevToken} = await import('../auth-dev.js');
    const current = await fixture();
    const target = current.documents[0]!;
    const viewer = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, 'viewer')],
    });
    const config = {readOnly: false};
    await expect(authorizeCollaborationConnection(
      target.documentId, viewer, config,
    )).resolves.toMatchObject({role: 'owner'});
    expect(config.readOnly).toBe(true);

    const denied = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
    });
    await expect(authorizeCollaborationConnection(
      target.documentId, denied, {readOnly: false},
    )).rejects.toThrow();
  });

  it('enforces current grants and locations in every downstream collaboration hook', async () => {
    const {
      authorizeCollaborationConnection,
      buildCollaborationServerConfiguration,
    } = await import('../collab.js');
    const {Database} = await import('@hocuspocus/extension-database');
    const {signDevToken} = await import('../auth-dev.js');
    const current = await fixture();
    const target = current.documents[0]!;
    const viewerToken = await signDevToken({
      bucket: 'default', prefix: `.flowdoc-tree/${current.treeId}/`,
      documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, 'viewer')],
    });
    const config = {readOnly: false};
    const context = await authorizeCollaborationConnection(target.documentId, viewerToken, config);
    expect(config.readOnly).toBe(true);
    const history = {record: vi.fn()};
    const hooks = buildCollaborationServerConfiguration(history as never);
    const database = hooks.extensions!.find((extension) => extension instanceof Database) as InstanceType<typeof Database>;

    await expect(hooks.onLoadDocument!({documentName: target.documentId, context} as never)).resolves.toBeUndefined();
    await expect(hooks.onDisconnect!({documentName: target.documentId, context} as never)).resolves.toBeUndefined();
    await expect(database.configuration.fetch({documentName: target.documentId, context} as never)).resolves.toBeInstanceOf(Uint8Array);
    await expect(hooks.onChange!({documentName: target.documentId, context} as never)).rejects.toMatchObject({code: 'TreeForbidden'});
    await expect(hooks.onStoreDocument!({documentName: target.documentId, lastContext: context} as never)).rejects.toMatchObject({code: 'TreeForbidden'});
    await expect(database.configuration.store({documentName: target.documentId, lastContext: context, state: Buffer.from([1])} as never)).rejects.toMatchObject({code: 'TreeForbidden'});
    expect(history.record).not.toHaveBeenCalled();

    const editorToken = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, 'editor')],
    });
    const editor = await authorizeCollaborationConnection(target.documentId, editorToken, {readOnly: false});
    await expect(hooks.onChange!({documentName: target.documentId, context: editor, transactionOrigin: {source: 'redis'}} as never)).resolves.toBeUndefined();
    await expect(hooks.onStoreDocument!({documentName: target.documentId, lastContext: editor} as never)).resolves.toBeUndefined();

    const outsideKey = `outside/${run}/${target.documentId}`;
    try {
      await pool.query('UPDATE documents SET key = $2 WHERE id = $1', [target.documentId, outsideKey]);
      await expect(hooks.onLoadDocument!({documentName: target.documentId, context} as never)).rejects.toMatchObject({code: 'NoSuchKey'});
    } finally {
      await pool.query('UPDATE documents SET key = $2 WHERE id = $1', [target.documentId, current.location.key]);
    }

    await pool.query("UPDATE document_trees SET migration_state = 'running' WHERE document_id = $1", [current.treeId]);
    await expect(hooks.onLoadDocument!({documentName: target.documentId, context: editor} as never)).rejects.toMatchObject({status: 503, code: 'TreeMigrationRequired'});
    await expect(hooks.onDisconnect!({documentName: target.documentId, context: editor} as never)).rejects.toMatchObject({status: 503, code: 'TreeMigrationRequired'});

    const deniedToken = await signDevToken({bucket: 'default', documentId: target.documentId, role: 'owner'});
    await expect(authorizeCollaborationConnection(target.documentId, deniedToken, {readOnly: false})).rejects.toMatchObject({status: 503, code: 'TreeMigrationRequired'});
  });

  it('intersects thread and block capabilities before nested document policy', async () => {
    const {signDevToken} = await import('../auth-dev.js');
    const current = await fixture();
    const target = current.documents[0]!;
    const thread = await createCommentThread(target.documentId, {
      id: `learned-thread-${run}`, quote: 'Learned quote', body: 'Learned comment',
      author: owner,
    });
    const requestFor = async (treeRole: DocumentRole) => ({
      headers: {authorization: `Bearer ${await signDevToken({
        bucket: 'default', documentId: target.documentId, role: 'owner',
        treeGrants: [grant(current.treeId, treeRole)],
      })}`},
    }) as never;

    await rejected(requireThreadAccess(
      await requestFor('viewer'), {} as never, target.documentId, thread.id, 'comment',
    ));
    await rejected(requireThreadAccess(
      await requestFor('viewer'), {} as never, target.documentId, thread.id, 'review',
    ));
    await rejected(requireThreadAccess(
      await requestFor('editor'), {} as never, target.documentId, thread.id, 'comment',
    ));
    await expect(requireThreadAccess(
      await requestFor('commenter'), {} as never, target.documentId, thread.id, 'comment',
    )).resolves.toMatchObject({documentId: target.documentId, claims: {role: 'owner'}});
    await expect(requireThreadAccess(
      await requestFor('owner'), {} as never, target.documentId, thread.id, 'comment',
    )).resolves.toMatchObject({documentId: target.documentId, claims: {role: 'owner'}});
    await expect(requireThreadAccess(
      await requestFor('reviewer'), {} as never, target.documentId, thread.id, 'review',
    )).resolves.toMatchObject({documentId: target.documentId, claims: {role: 'owner'}});
    const {Hocuspocus} = await import('@hocuspocus/server');
    const {Database} = await import('@hocuspocus/extension-database');
    const {getDocumentState} = await import('../db.js');
    const live = new Hocuspocus({quiet: true, extensions: [new Database({
      fetch: ({documentName}) => getDocumentState(documentName), store: async () => undefined,
    })]});
    const block = await pool.query<{block_id: string}>(
      'SELECT block_id FROM document_blocks WHERE document_id = $1 ORDER BY block_id LIMIT 1',
      [target.documentId],
    );
    const learnedBlockId = block.rows[0]!.block_id;
    try {
      await rejected(requireBlockAccess(
        await requestFor('viewer'), live, target.documentId, learnedBlockId, 'write',
      ));
      await expect(requireBlockAccess(
        await requestFor('editor'), live, target.documentId, learnedBlockId, 'write',
      )).resolves.toMatchObject({blockId: learnedBlockId, sectionKey: null});
    } finally {
      for (const document of [...live.documents.values()]) await live.unloadDocument(document);
    }
  });

  it('denies learned-ID attacks across production comments, assets, blocks, history, and exports', async () => {
    const {createApi} = await import('../api.js');
    const {Hocuspocus} = await import('@hocuspocus/server');
    const {Database} = await import('@hocuspocus/extension-database');
    const {createDocumentRecord, getDocumentState, pool: dbPool} = await import('../db.js');
    const {createInitialState} = await import('../seed.js');
    const {FLOWDOC_STAGING_KEY_PREFIX} = await import('../flowdoc/types.js');
    const {signDevToken} = await import('../auth-dev.js');
    const current = await fixture();
    const target = current.documents[0]!;
    const stagingId = randomUUID();
    const stagingKey = `${FLOWDOC_STAGING_KEY_PREFIX}${run}`;
    await createDocumentRecord(stagingId, 'default', stagingKey, 'Learned staging', createInitialState());
    const live = new Hocuspocus({quiet: true, extensions: [new Database({
      fetch: ({documentName}) => getDocumentState(documentName), store: async () => undefined,
    })]});
    const app = createApi(live, {
      record: vi.fn(), recordCreated: vi.fn(), recordSnapshot: vi.fn(), flush: vi.fn(),
    } as never);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve); server.once('error', reject);
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const token = async (treeRole: DocumentRole) => signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, treeRole)],
    });
    const viewer = await token('viewer');
    const editor = await token('editor');
    const commenter = await token('commenter');
    const treeOwner = await token('owner');
    const call = (path: string, access: string, method = 'GET', body?: unknown) => {
      const binary = Buffer.isBuffer(body);
      return fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${access}`,
          ...(body === undefined ? {} : {'content-type': binary ? 'image/png' : 'application/json'}),
        },
        ...(body === undefined ? {} : {body: binary ? body as unknown as BodyInit : JSON.stringify(body)}),
      });
    };

    try {
      const created = await call(`/api/documents/${target.documentId}/comments`, commenter, 'POST', {
        quote: 'anchor target', body: 'editor comment',
      });
      expect(created.status).toBe(201);
      const learnedThread = (await created.json() as {thread: {id: string}}).thread.id;
      await expect(call(
        `/api/documents/${target.documentId}/comments/${learnedThread}/replies`,
        viewer, 'POST', {body: 'viewer reply'},
      )).resolves.toMatchObject({status: 403});
      await expect(call(
        `/api/documents/${target.documentId}/comments/${learnedThread}/replies`,
        editor, 'POST', {body: 'editor without comment cannot reply'},
      )).resolves.toMatchObject({status: 403});
      await expect(call(
        `/api/documents/${target.documentId}/comments/${learnedThread}/replies`,
        commenter, 'POST', {body: 'comment-only reply'},
      )).resolves.toMatchObject({status: 201});
      await expect(call(
        `/api/documents/${target.documentId}/comments/${learnedThread}/replies`,
        treeOwner, 'POST', {body: 'tree owner reply'},
      )).resolves.toMatchObject({status: 201});

      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64',
      );
      const uploaded = await call(`/api/documents/${target.documentId}/assets`, editor, 'POST', png);
      expect(uploaded.status).toBe(201);
      const assetPayload = await uploaded.json() as {
        asset: {id: string; variants: Array<{name: string}>};
      };
      const learnedAsset = assetPayload.asset.id;
      const learnedVariant = assetPayload.asset.variants.at(-1)!.name;
      const rendition = await call(
        `/api/documents/${target.documentId}/assets/${learnedAsset}?variant=${learnedVariant}`, viewer,
      );
      expect(rendition.status).toBe(200);
      await expect(call(
        `/api/documents/${target.documentId}/assets/${learnedAsset}`, viewer, 'DELETE',
      )).resolves.toMatchObject({status: 403});

      const blocks = await call(`/api/documents/${target.documentId}/blocks`, viewer);
      expect(blocks.status).toBe(200);
      const learnedBlock = (await blocks.json() as {blocks: Array<{id: string}>}).blocks[0]!.id;
      await expect(call(
        `/api/documents/${target.documentId}/blocks/${learnedBlock}/markdown`,
        viewer, 'PUT', {markdown: 'forged viewer edit'},
      )).resolves.toMatchObject({status: 403});

      const history = await call(`/api/documents/${target.documentId}/history`, viewer);
      expect(history.status).toBe(200);
      const learnedVersion = (await history.json() as {versions: Array<{id: number}>}).versions[0]!.id;
      expect((await call(
        `/api/documents/${target.documentId}/history/${learnedVersion}`, viewer,
      )).status).toBe(200);
      await expect(call(
        `/api/documents/${target.documentId}/history/${learnedVersion}/restore`,
        viewer, 'POST', {},
      )).resolves.toMatchObject({status: 403});

      await expect(call(
        `/api/documents/${target.documentId}/export?profile=archive`, viewer,
      )).resolves.toMatchObject({status: 403});
      const exported = await call(
        `/api/documents/${target.documentId}/export?profile=content`, viewer,
      );
      expect(exported.status).toBe(200);
      expect(exported.headers.get('x-flowdoc-revision')).not.toBeNull();

      const cachedId = target.documentId;
      expect((await call(`/api/documents/${cachedId}/access`, viewer)).status).toBe(200);
      const bucketOwner = await signDevToken({bucket: 'default', role: 'owner'});
      expect((await call(
        `/api/buckets/default/documents/lookup?key=${encodeURIComponent(current.location.key)}`,
        bucketOwner,
      )).status).toBe(404);
      const stagingAccess = await signDevToken({bucket: 'default', documentId: stagingId, role: 'owner'});
      expect((await call(`/api/documents/${stagingId}`, stagingAccess)).status).toBe(404);
      expect((await call(
        `/api/buckets/default/documents/lookup?key=${encodeURIComponent(stagingKey)}`,
        bucketOwner,
      )).status).toBe(404);
      const listed = await call('/api/documents', viewer);
      expect(listed.status).toBe(403); // document-narrowed tokens cannot list collections
      const scopedViewer = await signDevToken({
        bucket: 'default', role: 'owner', treeGrants: [grant(current.treeId, 'viewer')],
      });
      await expect(call(
        `/api/documents/${target.documentId}/move`, scopedViewer, 'POST',
        {key: `learned-cache/${run}/${learnedAsset}`},
      )).resolves.toMatchObject({status: 403});
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      for (const document of [...live.documents.values()]) await live.unloadDocument(document);
      await dbPool.query('DELETE FROM documents WHERE id = $1', [stagingId]);
    }
  });

  it('delegates requireDocumentAccess through the same central guard', async () => {
    const current = await fixture();
    const target = current.documents[0]!;
    const {signDevToken} = await import('../auth-dev.js');
    const token = await signDevToken({
      bucket: 'default', documentId: target.documentId, role: 'owner',
      treeGrants: [grant(current.treeId, 'viewer')],
    });
    const req = {headers: {authorization: `Bearer ${token}`}} as never;
    await expect(requireTreeContentAccess(req, target.documentId, 'read')).resolves.toMatchObject({
      documentId: target.documentId, role: 'owner',
    });
    await expect(requireDocumentAccess(req, target.documentId, 'write')).rejects.toEqual(
      expect.objectContaining({status: 403, code: 'TreeForbidden'}),
    );
  });
});
