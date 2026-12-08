import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import type {Readiness} from './readiness.js';

// Same fake Hocuspocus/history seam as api-auth-http.test.ts: the markdown
// and translation modules are mocked, so `createApi` runs without a live
// collaboration server and readiness gating is the only behavior under
// test.
const mocks = vi.hoisted(() => {
  const document = (id: string) => ({
    createdAt: '2026-01-01T00:00:00.000Z',
    id,
    title: 'Test document',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  return {
    addCommentReply: vi.fn(),
    createCommentThread: vi.fn(async (documentId, input) => ({
      id: input.id,
      documentId,
      quote: input.quote,
      body: input.body,
      author: input.author,
      anchor: input.assetId
        ? {kind: 'image', assetId: input.assetId, x: input.x, y: input.y}
        : {kind: 'text'},
      createdAt: '2026-01-01T00:00:00.000Z',
      replies: [],
      resolved: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
    createInitialState: vi.fn(() => new Uint8Array()),
    deleteAsset: vi.fn(async () => undefined),
    deleteBlock: vi.fn(async () => undefined),
    deleteCommentThread: vi.fn(async () => true),
    deleteDocumentRecord: vi.fn(async () => true),
    deleteTranslation: vi.fn(),
    document,
    documentExists: vi.fn(async () => true),
    exportDocumentMarkdown: vi.fn(async () => ''),
    getDocument: vi.fn(async (id: string) => document(id)),
    getDocumentLocation: vi.fn(async (id: string) =>
      id === '11111111-1111-4111-8111-111111111111'
        ? {bucket: 'acme', id, key: 'contracts/msa'}
        : {bucket: 'other', id, key: 'secret/other'},
    ),
    getDocumentState: vi.fn(async () => null),
    getTranslation: vi.fn(async () => null),
    // A stored version so the snapshot-read (history detail) route serves
    // 200 without a live room; restore is always gated before it runs.
    getVersion: vi.fn(async () => ({
      createdAt: '2026-01-01T00:00:00.000Z',
      id: 1,
      state: Buffer.from([]),
    })),
    importDocumentMarkdown: vi.fn(async () => undefined),
    insertBlocks: vi.fn(async () => ({blockIds: [], inserted: 0})),
    listBlocks: vi.fn(async () => []),
    listCommentThreads: vi.fn(async (): Promise<unknown[]> => []),
    listCommentThreadPage: vi.fn(async () => ({items: [],nextCursor: null})),
    listCommentReplyPage: vi.fn(async () => ({items: [],nextCursor: null})),
    listTranslations: vi.fn(async () => []),
    listVersions: vi.fn(async () => []),
    markdownFromYState: vi.fn(() => ''),
    pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
    readBlockMarkdown: vi.fn(async () => ''),
    readStateAsJSON: vi.fn(() => ({root: {}})),
    renameDocument: vi.fn(async (id: string, title: string) => ({
      ...document(id),
      title,
    })),
    replaceBlockMarkdown: vi.fn(),
    restoreDocumentFromJSON: vi.fn(async () => new Uint8Array()),
    setCommentResolved: vi.fn(),
    translateDocument: vi.fn(),
    uploadAsset: vi.fn(),
  };
});

vi.mock('./buckets-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./buckets-db.js')>();
  return {
    ...actual,
    getBucket: vi.fn(async (name: string) => ({
      createdAt: '2026-01-01T00:00:00.000Z',
      name,
    })),
    listBucketDocuments: vi.fn(async (_scope, bucket: string) => ({
      bucket,
      commonPrefixes: [],
      delimiter: '',
      documents: [],
      isTruncated: false,
      maxKeys: 1000,
      prefix: '',
      sort: 'updated',
    })),
  };
});

vi.mock('./assets.js', () => ({
  AssetNotFoundError: class AssetNotFoundError extends Error {},
  AssetTooLargeError: class AssetTooLargeError extends Error {},
  UnsupportedImageError: class UnsupportedImageError extends Error {},
  deleteAsset: mocks.deleteAsset,
  readAsset: vi.fn(),
  uploadAsset: mocks.uploadAsset,
}));

vi.mock('./assets-db.js', () => ({
  getAsset: vi.fn(async () => null),
}));

vi.mock('./db.js', () => ({
  createDocumentRecord: vi.fn(),
  deleteDocumentRecord: mocks.deleteDocumentRecord,
  documentExists: mocks.documentExists,
  getDocument: mocks.getDocument,
  getDocumentLocation: mocks.getDocumentLocation,
  getDocumentState: mocks.getDocumentState,
  listDocuments: vi.fn(async () => []),
  pool: mocks.pool,
  renameDocument: mocks.renameDocument,
  updateDocumentState: vi.fn(async () => undefined),
}));

vi.mock('./comments-db.js', () => ({
  addCommentReply: mocks.addCommentReply,
  createCommentThread: mocks.createCommentThread,
  deleteCommentThread: mocks.deleteCommentThread,
  listCommentThreads: mocks.listCommentThreads,
  listCommentThreadPage: mocks.listCommentThreadPage,
  listCommentReplyPage: mocks.listCommentReplyPage,
  setCommentResolved: mocks.setCommentResolved,
}));

vi.mock('./history-db.js', () => ({
  getVersion: mocks.getVersion,
  listVersions: mocks.listVersions,
}));

vi.mock('./markdown.js', () => ({
  deleteBlock: mocks.deleteBlock,
  exportDocumentMarkdown: mocks.exportDocumentMarkdown,
  importDocumentMarkdown: mocks.importDocumentMarkdown,
  insertBlocks: mocks.insertBlocks,
  listBlocks: mocks.listBlocks,
  markdownFromYState: mocks.markdownFromYState,
  readBlockMarkdown: mocks.readBlockMarkdown,
  replaceBlockMarkdown: mocks.replaceBlockMarkdown,
  restoreDocumentFromJSON: mocks.restoreDocumentFromJSON,
}));

vi.mock('./seed.js', () => ({
  createInitialState: mocks.createInitialState,
  readStateAsJSON: mocks.readStateAsJSON,
}));

vi.mock('./translation-db.js', () => ({
  deleteTranslation: mocks.deleteTranslation,
  getTranslation: mocks.getTranslation,
  listTranslations: mocks.listTranslations,
}));

vi.mock('./translation.js', () => ({
  translateDocument: mocks.translateDocument,
}));

const ISSUER = 'https://app.example.test';
const AUDIENCE = 'lexical-collab';
const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const SERVICE_TOKEN = 'test-service-token';

type Role = 'viewer' | 'commenter' | 'editor' | 'owner';

let api: typeof import('./api.js');
let privateKey: CryptoKey;
let tempDir: string;

/** WebSocket readiness false models Redis down (or the heartbeat fenced). */
const redisDown: Readiness = {
  api: async () => ({checks: {}, ready: true}),
  websocket: async () => ({
    checks: {redis: {error: 'connect ECONNREFUSED 127.0.0.1:6379', ok: false}},
    ready: false,
  }),
};

const collaborationReady: Readiness = {
  api: async () => ({checks: {}, ready: true}),
  websocket: async () => ({checks: {}, ready: true}),
};

/** A broken probe must fail closed, like readiness.ts treats check errors. */
const probeBroken: Readiness = {
  api: async () => ({checks: {}, ready: true}),
  websocket: async () => {
    throw new Error('probe exploded');
  },
};

beforeAll(async () => {
  const keyPair = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  privateKey = keyPair.privateKey;

  tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-api-ready-test-'));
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
});

afterAll(async () => {
  await rm(tempDir, {force: true, recursive: true});
});

const servers: Server[] = [];

type TestApp = {
  request: (pathname: string, init?: RequestInit) => Promise<Response>;
};

/**
 * Builds a `createApi` app around the fake Hocuspocus/history seam and
 * injects the readiness object, then serves it over real HTTP.
 */
async function createTestApp(
  options: {readiness?: Readiness} = {},
): Promise<TestApp> {
  const app = api.createApi({} as never, {} as never, {
    readiness: options.readiness,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  servers.push(server);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    request: (pathname, init = {}) => fetch(`${baseUrl}${pathname}`, init),
  };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
});

beforeEach(() => {
  mocks.importDocumentMarkdown.mockClear();
  mocks.exportDocumentMarkdown.mockClear();
  mocks.insertBlocks.mockClear();
  mocks.listBlocks.mockClear();
  mocks.readBlockMarkdown.mockClear();
  mocks.replaceBlockMarkdown.mockClear();
  mocks.deleteBlock.mockClear();
  mocks.restoreDocumentFromJSON.mockClear();
  mocks.translateDocument.mockClear();
});

async function token(role: Role, documentId = DOCUMENT_ID): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    bucket: 'acme',
    color: '#2563eb',
    doc: documentId,
    name: 'Ada Lovelace',
    prefix: 'contracts/',
    role,
  })
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject('user_123')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + 60)
    .sign(privateKey);
}

function bearer(value: string): Record<string, string> {
  return {authorization: `Bearer ${value}`};
}

async function call(
  app: TestApp,
  method: string,
  pathname: string,
  options: {body?: unknown; role?: Role} = {},
): Promise<Response> {
  return app.request(pathname, {
    ...(options.body === undefined
      ? {}
      : {body: JSON.stringify(options.body)}),
    headers: {
      ...(options.body === undefined
        ? {}
        : {'content-type': 'application/json'}),
      ...bearer(await token(options.role ?? 'viewer')),
    },
    method,
  });
}

describe('API collaboration readiness gating', () => {
  it('rejects a markdown write with 503 when redis is unavailable', async () => {
    const app = await createTestApp({readiness: redisDown});
    const response = await call(
      app,
      'PUT',
      `/api/documents/${DOCUMENT_ID}/markdown`,
      {body: {markdown: '# x'}, role: 'editor'},
    );
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('CollaborationUnavailable');
    expect(mocks.importDocumentMarkdown).not.toHaveBeenCalled();
  });

  it('still serves read-only document metadata while redis is down', async () => {
    const app = await createTestApp({readiness: redisDown});
    const response = await call(app, 'GET', `/api/documents/${DOCUMENT_ID}`);
    expect(response.status).not.toBe(503);
    expect((await response.json()).id).toBe(DOCUMENT_ID);
  });

  it.each([
    ['GET', '/markdown', 'viewer'],
    ['PUT', '/markdown', 'editor'],
    ['GET', '/blocks', 'viewer'],
    ['GET', '/blocks/block-1', 'viewer'],
    ['GET', '/blocks/block-1/markdown', 'viewer'],
    ['PUT', '/blocks/block-1/markdown', 'editor'],
    ['POST', '/blocks', 'editor'],
    ['DELETE', '/blocks/block-1', 'editor'],
    ['POST', '/history/1/restore', 'editor'],
    ['POST', '/translations/de', 'editor'],
  ] as const)(
    'returns 503 CollaborationUnavailable for %s /api/documents/:id%s while redis is down',
    async (method, suffix, role) => {
      const app = await createTestApp({readiness: redisDown});
      const response = await call(
        app,
        method,
        `/api/documents/${DOCUMENT_ID}${suffix}`,
        {
          body: method === 'GET' || method === 'DELETE' ? undefined : {},
          role,
        },
      );
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('CollaborationUnavailable');
    },
  );

  it('keeps non-live routes available while redis is down', async () => {
    const app = await createTestApp({readiness: redisDown});

    const comments = await call(
      app,
      'GET',
      `/api/documents/${DOCUMENT_ID}/comments`,
    );
    expect(comments.status).toBe(200);

    const historyList = await call(
      app,
      'GET',
      `/api/documents/${DOCUMENT_ID}/history`,
    );
    expect(historyList.status).toBe(200);

    // The archived snapshot is rendered from stored state, not a live room.
    const snapshot = await call(
      app,
      'GET',
      `/api/documents/${DOCUMENT_ID}/history/1`,
    );
    expect(snapshot.status).toBe(200);
    expect((await snapshot.json()).version.markdown).toBe('');

    const translations = await call(
      app,
      'GET',
      `/api/documents/${DOCUMENT_ID}/translations`,
    );
    expect(translations.status).toBe(200);

    // Served from the database, so the route still answers (404 here) rather
    // than being gated.
    const missingTranslation = await call(
      app,
      'GET',
      `/api/documents/${DOCUMENT_ID}/translations/de`,
    );
    expect(missingTranslation.status).toBe(404);
  });

  it('fails closed when the websocket readiness probe throws', async () => {
    const app = await createTestApp({readiness: probeBroken});
    const response = await call(
      app,
      'PUT',
      `/api/documents/${DOCUMENT_ID}/markdown`,
      {body: {markdown: '# x'}, role: 'editor'},
    );
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('CollaborationUnavailable');
    expect(mocks.importDocumentMarkdown).not.toHaveBeenCalled();
  });

  it('serves markdown writes when collaboration is ready', async () => {
    const app = await createTestApp({readiness: collaborationReady});
    const response = await call(
      app,
      'PUT',
      `/api/documents/${DOCUMENT_ID}/markdown`,
      {body: {markdown: '# ready'}, role: 'editor'},
    );
    expect(response.status).toBe(200);
    expect(mocks.importDocumentMarkdown).toHaveBeenCalledTimes(1);
  });

  it('keeps collaboration routes working without a readiness object', async () => {
    // Legacy two-argument callers (existing tests) must not be gated.
    const app = await createTestApp({});
    const response = await call(
      app,
      'PUT',
      `/api/documents/${DOCUMENT_ID}/markdown`,
      {body: {markdown: '# legacy'}, role: 'editor'},
    );
    expect(response.status).toBe(200);
    expect(mocks.importDocumentMarkdown).toHaveBeenCalledTimes(1);
  });
});
