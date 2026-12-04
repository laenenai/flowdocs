import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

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
      ...input,
      createdAt: '2026-01-01T00:00:00.000Z',
      documentId,
      replies: [],
      resolved: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
    })),
    createDocumentRecord: vi.fn(),
    createInitialState: vi.fn(() => new Uint8Array()),
    deleteCommentThread: vi.fn(async () => true),
    deleteDocumentRecord: vi.fn(async () => true),
    deleteTranslation: vi.fn(),
    document,
    documentExists: vi.fn(async () => true),
    exportDocumentMarkdown: vi.fn(async () => ''),
    getDocument: vi.fn(async (id: string) => document(id)),
    getDocumentState: vi.fn(async () => null),
    getTranslation: vi.fn(async () => null),
    getVersion: vi.fn(async () => null),
    importDocumentMarkdown: vi.fn(async () => undefined),
    insertBlocks: vi.fn(async () => ({blockIds: [], inserted: 0})),
    listBlocks: vi.fn(async () => []),
    listCommentThreads: vi.fn(async () => []),
    listDocuments: vi.fn(async () => []),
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
    updateDocumentState: vi.fn(async () => undefined),
  };
});

vi.mock('./db.js', () => ({
  createDocumentRecord: mocks.createDocumentRecord,
  deleteDocumentRecord: mocks.deleteDocumentRecord,
  documentExists: mocks.documentExists,
  getDocument: mocks.getDocument,
  getDocumentState: mocks.getDocumentState,
  listDocuments: mocks.listDocuments,
  pool: mocks.pool,
  renameDocument: mocks.renameDocument,
  updateDocumentState: mocks.updateDocumentState,
}));

vi.mock('./comments-db.js', () => ({
  addCommentReply: mocks.addCommentReply,
  createCommentThread: mocks.createCommentThread,
  deleteCommentThread: mocks.deleteCommentThread,
  listCommentThreads: mocks.listCommentThreads,
  setCommentResolved: mocks.setCommentResolved,
}));

vi.mock('./history-db.js', () => ({
  getVersion: mocks.getVersion,
  listVersions: mocks.listVersions,
}));

vi.mock('./markdown.js', () => ({
  deleteBlock: vi.fn(),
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
const OTHER_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';
const SERVICE_TOKEN = 'test-service-token';

let api: typeof import('./api.js');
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

  tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-api-auth-test-'));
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

  const app = api.createApi(
    {} as never,
    {} as never,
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

async function token(
  role: 'viewer' | 'commenter' | 'editor' | 'owner',
  documentId = DOCUMENT_ID,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    color: '#2563eb',
    doc: documentId,
    name: 'Ada Lovelace',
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

function request(
  pathname: string,
  options: RequestInit = {},
): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, options);
}

function bearer(value: string): Record<string, string> {
  return {authorization: `Bearer ${value}`};
}

describe('real HTTP auth boundaries', () => {
  it('returns 401 for a missing document token', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}`);
    expect(response.status).toBe(401);
  });

  it('returns 403 when a token for document A accesses document B', async () => {
    const response = await request(`/api/documents/${OTHER_DOCUMENT_ID}`, {
      headers: bearer(await token('owner', DOCUMENT_ID)),
    });
    expect(response.status).toBe(403);
  });

  it('accepts a valid token and returns the document', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}`, {
      headers: bearer(await token('viewer')),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).id).toBe(DOCUMENT_ID);
  });

  it('requires the service token for collection routes', async () => {
    const missing = await request('/api/documents');
    expect(missing.status).toBe(401);

    const wrong = await request('/api/documents', {
      headers: bearer('wrong-service-token'),
    });
    expect(wrong.status).toBe(401);

    const accepted = await request('/api/documents', {
      headers: bearer(SERVICE_TOKEN),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({documents: []});
  });

  it('enforces viewer/editor write capability at the route level', async () => {
    const viewer = await request(`/api/documents/${DOCUMENT_ID}/markdown`, {
      body: JSON.stringify({markdown: '# nope'}),
      headers: {
        ...bearer(await token('viewer')),
        'content-type': 'application/json',
      },
      method: 'PUT',
    });
    expect(viewer.status).toBe(403);

    mocks.importDocumentMarkdown.mockClear();
    const editor = await request(`/api/documents/${DOCUMENT_ID}/markdown`, {
      body: JSON.stringify({markdown: '# yes'}),
      headers: {
        ...bearer(await token('editor')),
        'content-type': 'application/json',
        'x-actor-id': 'mallory',
        'x-actor-name': 'Mallory',
      },
      method: 'PUT',
    });
    expect(editor.status).toBe(200);
    expect(mocks.importDocumentMarkdown).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      '# yes',
      {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
    );
  });

  it('requires commenter capability for comments and attributes the claim actor', async () => {
    const viewer = await request(`/api/documents/${DOCUMENT_ID}/comments`, {
      body: JSON.stringify({body: 'nope', id: 'c1', quote: 'nope'}),
      headers: {
        ...bearer(await token('viewer')),
        'content-type': 'application/json',
      },
      method: 'POST',
    });
    expect(viewer.status).toBe(403);

    mocks.createCommentThread.mockClear();
    const commenter = await request(
      `/api/documents/${DOCUMENT_ID}/comments`,
      {
        body: JSON.stringify({body: 'hello', id: 'c2', quote: 'hello'}),
        headers: {
          ...bearer(await token('commenter')),
          'content-type': 'application/json',
          'x-actor-id': 'mallory',
          'x-actor-name': 'Mallory',
        },
        method: 'POST',
      },
    );
    expect(commenter.status).toBe(201);
    expect(mocks.createCommentThread).toHaveBeenCalledWith(
      DOCUMENT_ID,
      expect.objectContaining({
        author: {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
      }),
    );
  });

  it('requires owner capability for rename', async () => {
    const editor = await request(`/api/documents/${DOCUMENT_ID}`, {
      body: JSON.stringify({title: 'Nope'}),
      headers: {
        ...bearer(await token('editor')),
        'content-type': 'application/json',
      },
      method: 'PATCH',
    });
    expect(editor.status).toBe(403);

    const owner = await request(`/api/documents/${DOCUMENT_ID}`, {
      body: JSON.stringify({title: 'Owned'}),
      headers: {
        ...bearer(await token('owner')),
        'content-type': 'application/json',
      },
      method: 'PATCH',
    });
    expect(owner.status).toBe(200);
    expect((await owner.json()).title).toBe('Owned');
  });
});
