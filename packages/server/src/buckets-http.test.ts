import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => {
  const documentId = '11111111-1111-4111-8111-111111111111';
  const otherId = '22222222-2222-4222-8222-222222222222';
  const acmeLocation = {bucket: 'acme', id: documentId, key: 'contracts/msa'};
  const betaLocation = {bucket: 'beta', id: otherId, key: 'legal/nda'};

  return {
    acmeLocation,
    betaLocation,
    closeConnections: vi.fn(),
    createBucket: vi.fn(async (name: string, displayName: string | undefined) => ({
      name,
      ...(displayName === undefined ? {} : {displayName}),
      createdAt: '2026-12-05T00:00:00.000Z',
    })),
    createDocumentRecord: vi.fn(
      async (id: string, bucket: string, key: string, title: string) => ({
        address: `${bucket}/${key}`,
        bucket,
        createdAt: '2026-12-05T00:00:00.000Z',
        id,
        key,
        title,
        updatedAt: '2026-12-05T00:00:00.000Z',
      }),
    ),
    deleteBucket: vi.fn(async () => undefined),
    deleteDocumentRecord: vi.fn(async () => true),
    documentId,
    getBucket: vi.fn(async (name: string) =>
      name === 'acme' || name === 'beta' || name === 'default'
        ? {
            createdAt: '2026-12-05T00:00:00.000Z',
            name,
          }
        : null,
    ),
    getDocument: vi.fn(async (id: string) => ({
      address: 'acme/contracts/msa',
      bucket: 'acme',
      createdAt: '2026-12-05T00:00:00.000Z',
      id,
      key: 'contracts/msa',
      title: 'MSA',
      updatedAt: '2026-12-05T00:00:00.000Z',
    })),
    getDocumentLocation: vi.fn(async (id: string) =>
      id === documentId
        ? acmeLocation
        : id === otherId
          ? betaLocation
          : null,
    ),
    listBucketDocuments: vi.fn(async (_scope, bucket: string) => ({
      bucket,
      commonPrefixes: [],
      delimiter: '' as const,
      documents: [
        {
          address: `${bucket}/contracts/msa`,
          bucket,
          createdAt: '2026-12-05T00:00:00.000Z',
          id: documentId,
          key: 'contracts/msa',
          title: 'MSA',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      isTruncated: false,
      maxKeys: 100,
      prefix: 'contracts/',
      sort: 'key' as const,
    })),
    listBuckets: vi.fn(async () => [
      {createdAt: '2026-12-05T00:00:00.000Z', name: 'acme'},
    ]),
    lookupDocument: vi.fn(async (bucket: string, key: string) =>
      bucket === 'acme' && key === 'contracts/existing'
        ? {
            address: `${bucket}/${key}`,
            bucket,
            createdAt: '2026-12-05T00:00:00.000Z',
            id: documentId,
            key,
            title: 'Existing',
            updatedAt: '2026-12-05T00:00:00.000Z',
          }
        : null,
    ),
    moveDocumentRecord: vi.fn(
      async (id: string, _from, to: {bucket: string; key: string}) => ({
        address: `${to.bucket}/${to.key}`,
        bucket: to.bucket,
        createdAt: '2026-12-05T00:00:00.000Z',
        id,
        key: to.key,
        title: 'MSA',
        updatedAt: '2026-12-05T01:00:00.000Z',
      }),
    ),
    otherId,
    recordCreated: vi.fn(async () => undefined),
    instantiateTree: vi.fn(async ({id, bucket, key, title}: {
      id: string; bucket: string; key: string; title: string;
    }) => ({
      document: {
        address: `${bucket}/${key}`,
        bucket,
        createdAt: '2026-12-05T00:00:00.000Z',
        id,
        key,
        kind: 'tree' as const,
        title,
        updatedAt: '2026-12-05T00:00:00.000Z',
      },
      placementMap: {},
      rootId: 'root-node',
      template: {id: 'flowdoc/blank-tree', manifestHash: 'hash', version: '1.0.0'},
      treeVersion: 1,
    })),
    defaultTreeRecord: {
      bucket: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      createdBy: null,
      label: {en: 'Blank tree'},
      manifest: {kind: 'tree', schema: 1},
      manifestHash: 'hash',
      publishedAt: '2026-12-05T00:00:00.000Z',
      scope: 'deployment' as const,
      status: 'published' as const,
      templateId: 'flowdoc/blank-tree',
      version: '1.0.0',
    },
    renameDocument: vi.fn(async (id: string, title: string) => ({
      address: 'acme/contracts/msa',
      bucket: 'acme',
      createdAt: '2026-12-05T00:00:00.000Z',
      id,
      key: 'contracts/msa',
      title,
      updatedAt: '2026-12-05T00:00:00.000Z',
    })),
  };
});

vi.mock('./assets.js', () => ({
  AssetNotFoundError: class AssetNotFoundError extends Error {},
  AssetTooLargeError: class AssetTooLargeError extends Error {},
  UnsupportedImageError: class UnsupportedImageError extends Error {},
  assertStorageConfigured: vi.fn(async () => undefined),
  deleteAsset: vi.fn(),
  readAsset: vi.fn(),
  uploadAsset: vi.fn(),
}));

vi.mock('./assets-db.js', () => ({getAsset: vi.fn()}));

vi.mock('./tree/instantiate.js', () => ({
  instantiateTree: mocks.instantiateTree,
}));

vi.mock('./templates/default-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./templates/default-tree.js')>();
  return {
    ...actual,
    verifyDefaultTreeTemplate: vi.fn(async () => mocks.defaultTreeRecord),
  };
});

vi.mock('./db.js', () => ({
  createDocumentFromTemplate: vi.fn(),
  createDocumentRecord: mocks.createDocumentRecord,
  deleteDocumentRecord: mocks.deleteDocumentRecord,
  documentExists: vi.fn(async () => true),
  getDocument: mocks.getDocument,
  getDocumentLocation: mocks.getDocumentLocation,
  getDocumentState: vi.fn(async () => null),
  listDocuments: vi.fn(async () => []),
  moveDocumentRecord: mocks.moveDocumentRecord,
  pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
  renameDocument: mocks.renameDocument,
  updateDocumentState: vi.fn(async () => undefined),
}));

vi.mock('./buckets-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./buckets-db.js')>();
  return {
    ...actual,
    createBucket: mocks.createBucket,
    deleteBucket: mocks.deleteBucket,
    getBucket: mocks.getBucket,
    listBucketDocuments: mocks.listBucketDocuments,
    listBuckets: mocks.listBuckets,
    lookupDocument: mocks.lookupDocument,
  };
});

vi.mock('./comments-db.js', () => ({
  addCommentReply: vi.fn(),
  createCommentThread: vi.fn(),
  deleteCommentThread: vi.fn(),
  listCommentThreads: vi.fn(async () => []),
  listCommentThreadPage: vi.fn(async () => ({items: [],nextCursor: null})),
  listCommentReplyPage: vi.fn(async () => ({items: [],nextCursor: null})),
  setCommentResolved: vi.fn(),
}));

vi.mock('./history-db.js', () => ({
  getVersion: vi.fn(),
  listVersions: vi.fn(async () => []),
}));

vi.mock('./markdown.js', () => ({
  deleteBlock: vi.fn(),
  exportDocumentMarkdown: vi.fn(async () => ''),
  importDocumentMarkdown: vi.fn(),
  insertBlocks: vi.fn(),
  listBlocks: vi.fn(async () => []),
  markdownFromYState: vi.fn(() => ''),
  readBlockMarkdown: vi.fn(async () => ''),
  replaceBlockMarkdown: vi.fn(),
  restoreDocumentFromJSON: vi.fn(),
}));

vi.mock('./seed.js', () => ({
  createInitialState: vi.fn(() => new Uint8Array()),
  readStateAsJSON: vi.fn(() => ({root: {}})),
}));

vi.mock('./translation-db.js', () => ({
  deleteTranslation: vi.fn(),
  getTranslation: vi.fn(),
  listTranslations: vi.fn(async () => []),
}));

vi.mock('./translation.js', () => ({translateDocument: vi.fn()}));

const ISSUER = 'https://app.example.test';
const AUDIENCE = 'lexical-collab';
const DOCUMENT_ID = mocks.documentId;
const OTHER_ID = mocks.otherId;
const SERVICE_TOKEN = 'test-service-token';

let api: typeof import('./api.js');
let types: typeof import('./types.js');
let privateKey: CryptoKey;
let tempDir: string;
let httpServer: Server;
let baseUrl: string;

beforeAll(async () => {
  const keyPair = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  privateKey = keyPair.privateKey;

  tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-buckets-http-'));
  const keyFile = path.join(tempDir, 'public.pem');
  await writeFile(keyFile, await exportSPKI(keyPair.publicKey), 'utf8');

  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'jwt';
  process.env.AUTH_ISSUER = ISSUER;
  process.env.AUTH_AUDIENCE = AUDIENCE;
  process.env.AUTH_PUBLIC_KEY_FILE = keyFile;
  process.env.AUTH_SERVICE_TOKEN = SERVICE_TOKEN;
  delete process.env.AUTH_DISABLE_COLLECTION_ROUTES;

  vi.resetModules();
  api = await import('./api.js');
  types = await import('./types.js');
  const app = api.createApi(
    {closeConnections: mocks.closeConnections} as never,
    {recordCreated: mocks.recordCreated} as never,
  );
  httpServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolve()));
  });
  await rm(tempDir, {force: true, recursive: true});
});

type TokenOptions = {
  bucket?: string;
  documentId?: string;
  prefix?: string;
  role?: 'viewer' | 'commenter' | 'editor' | 'owner';
};

async function token(options: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    bucket: options.bucket ?? 'acme',
    color: '#2563eb',
    name: 'Ada Lovelace',
    prefix: options.prefix ?? 'contracts/',
    role: options.role ?? 'owner',
  };
  if (options.documentId !== undefined) {
    payload.doc = options.documentId;
  }
  return new SignJWT(payload)
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject('user_123')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + 60)
    .sign(privateKey);
}

function request(
  pathname: string,
  options: RequestInit = {},
): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, options);
}

function bearer(value: string): Record<string, string> {
  return {authorization: `Bearer ${value}`};
}

function jsonHeaders(value: string): Record<string, string> {
  return {...bearer(value), 'content-type': 'application/json'};
}

describe('bucket discovery and administration', () => {
  it('lists only the scope bucket for a scoped token', async () => {
    mocks.listBuckets.mockClear();
    const response = await request('/api/buckets', {
      headers: bearer(await token()),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      buckets: [{createdAt: '2026-12-05T00:00:00.000Z', name: 'acme'}],
    });
    expect(mocks.listBuckets).not.toHaveBeenCalled();
  });

  it('lists every bucket for the service token', async () => {
    mocks.listBuckets.mockClear();
    const response = await request('/api/buckets', {
      headers: bearer(SERVICE_TOKEN),
    });
    expect(response.status).toBe(200);
    expect(mocks.listBuckets).toHaveBeenCalled();
  });

  it('lets the service token create a bucket but not a scoped token', async () => {
    const denied = await request('/api/buckets', {
      body: JSON.stringify({name: 'gamma'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });
    expect(denied.status).toBe(403);

    mocks.createBucket.mockClear();
    const created = await request('/api/buckets', {
      body: JSON.stringify({displayName: 'Gamma', name: 'gamma'}),
      headers: jsonHeaders(SERVICE_TOKEN),
      method: 'POST',
    });
    expect(created.status).toBe(201);
    expect(mocks.createBucket).toHaveBeenCalledWith(
      'gamma',
      'Gamma',
      expect.objectContaining({id: 'service-account'}),
    );
  });

  it('hides other buckets from a scoped token with 404', async () => {
    const response = await request('/api/buckets/beta', {
      headers: bearer(await token()),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe('NoSuchBucket');
  });

  it('reports an unknown bucket and a non-empty delete', async () => {
    mocks.getBucket.mockResolvedValueOnce(null);
    const missing = await request('/api/buckets/missing', {
      headers: bearer(SERVICE_TOKEN),
    });
    expect(missing.status).toBe(404);

    mocks.deleteBucket.mockRejectedValueOnce(
      new types.HttpError(409, 'Bucket is not empty', 'BucketNotEmpty'),
    );
    const nonEmpty = await request('/api/buckets/acme', {
      headers: bearer(SERVICE_TOKEN),
      method: 'DELETE',
    });
    expect(nonEmpty.status).toBe(409);
  });
});

describe('bucket document routes', () => {
  it('lists with the token scope and rejects another bucket or prefix', async () => {
    mocks.listBucketDocuments.mockClear();
    const response = await request(
      '/api/buckets/acme/documents?prefix=contracts/2026&max-keys=25',
      {headers: bearer(await token())},
    );
    expect(response.status).toBe(200);
    expect(mocks.listBucketDocuments).toHaveBeenCalledWith(
      expect.objectContaining({bucket: 'acme', prefix: 'contracts/'}),
      'acme',
      expect.objectContaining({maxKeys: 25, prefix: 'contracts/2026'}),
    );

    const other = await request('/api/buckets/beta/documents', {
      headers: bearer(await token()),
    });
    expect(other.status).toBe(403);

    const broad = await request(
      '/api/buckets/acme/documents?prefix=contracts-secret/',
      {headers: bearer(await token())},
    );
    expect(broad.status).toBe(403);
  });

  it('creates a blank tree with an explicit key inside the scope', async () => {
    mocks.instantiateTree.mockClear();
    mocks.createDocumentRecord.mockClear();
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({key: 'contracts/new', title: 'New contract'}),
      headers: jsonHeaders(await token({role: 'editor'})),
      method: 'POST',
    });
    expect(response.status).toBe(201);
    expect(mocks.instantiateTree).toHaveBeenCalledWith(expect.objectContaining({
      bucket: 'acme',
      key: 'contracts/new',
      template: mocks.defaultTreeRecord,
      title: 'New contract',
    }));
    expect(mocks.createDocumentRecord).not.toHaveBeenCalled();

    const body = await response.json();
    expect(body).toMatchObject({
      document: {
        address: 'acme/contracts/new',
        bucket: 'acme',
        key: 'contracts/new',
        kind: 'tree',
      },
      treeVersion: 1,
    });
  });

  it('creates a blank tree for the service token with the supplied author', async () => {
    mocks.instantiateTree.mockClear();
    mocks.createDocumentRecord.mockClear();
    mocks.recordCreated.mockClear();
    const author = {id: 'service-author', name: 'Service Author'};
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({title: 'Service Tree', author}),
      headers: jsonHeaders(SERVICE_TOKEN),
      method: 'POST',
    });
    expect(response.status).toBe(201);
    expect(mocks.instantiateTree).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({id: 'service-account'}),
      bucket: 'acme',
      owner: author,
      template: mocks.defaultTreeRecord,
      title: 'Service Tree',
    }));
    expect(mocks.createDocumentRecord).not.toHaveBeenCalled();
    expect(mocks.recordCreated).not.toHaveBeenCalled();
    expect((await response.json())).toMatchObject({
      document: {bucket: 'acme', kind: 'tree', title: 'Service Tree'},
      treeVersion: 1,
    });
  });

  it('generates a collision-free tree key from the title', async () => {
    mocks.instantiateTree.mockClear();
    mocks.lookupDocument
      .mockResolvedValueOnce({id: 'existing'} as never)
      .mockResolvedValueOnce(null);

    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({title: 'My Title'}),
      headers: jsonHeaders(await token({role: 'editor'})),
      method: 'POST',
    });
    expect(response.status).toBe(201);
    expect(mocks.instantiateTree).toHaveBeenCalledWith(expect.objectContaining({
      bucket: 'acme',
      key: 'contracts/my-title-2',
      title: 'My Title',
    }));
  });

  it('rejects explicit out-of-scope keys and document tokens', async () => {
    const outside = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({key: 'contracts-secret/new'}),
      headers: jsonHeaders(await token({role: 'editor'})),
      method: 'POST',
    });
    expect(outside.status).toBe(403);

    const documentToken = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({key: 'contracts/new'}),
      headers: jsonHeaders(await token({documentId: DOCUMENT_ID})),
      method: 'POST',
    });
    expect(documentToken.status).toBe(403);
  });

  it('returns 409 when create collides with an existing key', async () => {
    mocks.instantiateTree.mockRejectedValueOnce(
      new types.KeyAlreadyExistsError(),
    );
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({key: 'contracts/existing'}),
      headers: jsonHeaders(await token({role: 'editor'})),
      method: 'POST',
    });
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('KeyAlreadyExists');
  });

  it('looks up a key inside the scope and hides outside keys', async () => {
    const found = await request(
      '/api/buckets/acme/documents/lookup?key=contracts/existing',
      {headers: bearer(await token())},
    );
    expect(found.status).toBe(200);
    expect((await found.json()).key).toBe('contracts/existing');

    mocks.lookupDocument.mockClear();
    const hidden = await request(
      '/api/buckets/acme/documents/lookup?key=contracts-secret/x',
      {headers: bearer(await token())},
    );
    expect(hidden.status).toBe(404);
    expect((await hidden.json()).code).toBe('NoSuchKey');
    expect(mocks.lookupDocument).not.toHaveBeenCalled();
  });
});

describe('move', () => {
  it('moves within scope and closes live connections', async () => {
    mocks.moveDocumentRecord.mockClear();
    mocks.closeConnections.mockClear();

    const response = await request(`/api/documents/${DOCUMENT_ID}/move`, {
      body: JSON.stringify({key: 'contracts/moved'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(mocks.moveDocumentRecord).toHaveBeenCalledWith(
      DOCUMENT_ID,
      mocks.acmeLocation,
      {bucket: 'acme', key: 'contracts/moved'},
      expect.objectContaining({id: 'user_123'}),
    );
    expect(mocks.closeConnections).toHaveBeenCalledWith(DOCUMENT_ID);
  });

  it('requires owner on the source document', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}/move`, {
      body: JSON.stringify({key: 'contracts/moved'}),
      headers: jsonHeaders(await token({role: 'editor'})),
      method: 'POST',
    });
    expect(response.status).toBe(403);
  });

  it('rejects a destination outside the prefix and a cross-bucket scope move', async () => {
    const outside = await request(`/api/documents/${DOCUMENT_ID}/move`, {
      body: JSON.stringify({key: 'contracts-secret/moved'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });
    expect(outside.status).toBe(403);

    const cross = await request(`/api/documents/${DOCUMENT_ID}/move`, {
      body: JSON.stringify({bucket: 'beta', key: 'contracts/moved'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });
    expect(cross.status).toBe(403);
  });

  it('lets the service token move across buckets', async () => {
    mocks.moveDocumentRecord.mockClear();
    const response = await request(`/api/documents/${DOCUMENT_ID}/move`, {
      body: JSON.stringify({bucket: 'beta', key: 'legal/msa'}),
      headers: jsonHeaders(SERVICE_TOKEN),
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(mocks.moveDocumentRecord).toHaveBeenCalledWith(
      DOCUMENT_ID,
      mocks.acmeLocation,
      {bucket: 'beta', key: 'legal/msa'},
      expect.objectContaining({id: 'service-account'}),
    );
  });

  it('returns 404 for an out-of-scope source id', async () => {
    const response = await request(`/api/documents/${OTHER_ID}/move`, {
      body: JSON.stringify({key: 'contracts/moved'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });
    expect(response.status).toBe(404);
  });

  it('returns 409 for a destination collision', async () => {
    mocks.moveDocumentRecord.mockRejectedValueOnce(
      new types.KeyAlreadyExistsError(),
    );
    const response = await request(`/api/documents/${DOCUMENT_ID}/move`, {
      body: JSON.stringify({key: 'contracts/taken'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });
    expect(response.status).toBe(409);
  });
});
