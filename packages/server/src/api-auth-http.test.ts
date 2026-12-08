import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {
  AssetNotFoundError,
  AssetTooLargeError,
  UnsupportedImageError,
} from './assets.js';

const mocks = vi.hoisted(() => {
  const document = (id: string) => ({
    createdAt: '2026-01-01T00:00:00.000Z',
    id,
    title: 'Test document',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });

  return {
    addCommentReply: vi.fn(),
    assertStorageConfigured: vi.fn(async () => undefined),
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
    createDocumentRecord: vi.fn(),
    createInitialState: vi.fn(() => new Uint8Array()),
    deleteAsset: vi.fn(async () => undefined),
    deleteCommentThread: vi.fn(async () => true),
    deleteDocumentRecord: vi.fn(async () => true),
    deleteTranslation: vi.fn(),
    document,
    documentExists: vi.fn(async () => true),
    exportDocumentMarkdown: vi.fn(async () => ''),
    getAsset: vi.fn(async (documentId: string, assetId: string) =>
      documentId === '11111111-1111-4111-8111-111111111111' &&
      assetId === '33333333-3333-4333-8333-333333333333'
        ? {documentId, id: assetId}
        : null,
    ),
    getDocument: vi.fn(async (id: string) => document(id)),
    getDocumentLocation: vi.fn(async (id: string) =>
      id === '11111111-1111-4111-8111-111111111111'
        ? {bucket: 'acme', id, key: 'contracts/msa'}
        : {bucket: 'other', id, key: 'secret/other'},
    ),
    getDocumentState: vi.fn(async () => null),
    getTranslation: vi.fn(async () => null),
    getVersion: vi.fn(async () => null),
    importDocumentMarkdown: vi.fn(async () => undefined),
    insertBlocks: vi.fn(async () => ({blockIds: [], inserted: 0})),
    listBlocks: vi.fn(
      async (): Promise<
        Array<{id: string; index: number; text: string; type: string}>
      > => [],
    ),
    listCommentThreads: vi.fn(async (): Promise<unknown[]> => []),
    listCommentThreadPage: vi.fn(async (): Promise<{items: unknown[]; nextCursor: number | null}> => ({items: [],nextCursor: null})),
    listCommentReplyPage: vi.fn(async () => ({items: [],nextCursor: null})),
    listDocuments: vi.fn(async () => []),
    listTranslations: vi.fn(async () => []),
    listVersions: vi.fn(async () => []),
    markdownFromYState: vi.fn(() => ''),
    pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
    readAsset: vi.fn(
      async (
        documentId: string,
        assetId: string,
        variant: 'thumb' | 'medium' | 'full' = 'full',
      ) => ({
        asset: {
          byteSize: 3,
          createdAt: '2026-01-01T00:00:00.000Z',
          documentId,
          height: 1,
          id: assetId,
          mimeType: 'image/png',
          sha256: 'a'.repeat(64),
          variants: [
            {
              byteSize: 3,
              height: 1,
              mimeType: 'image/png',
              name: 'full',
              sha256: 'a'.repeat(64),
              width: 1,
            },
          ],
          width: 1,
        },
        byteSize: 3,
        bytes: Buffer.from(variant === 'full' ? 'png' : variant),
        mimeType: 'image/png',
        sha256: 'a'.repeat(64),
      }),
    ),
    readBlockMarkdown: vi.fn(async () => ''),
    readStateAsJSON: vi.fn(() => ({root: {}})),
    renameDocument: vi.fn(async (id: string, title: string) => ({
      ...document(id),
      title,
    })),
    replaceBlockMarkdown: vi.fn(),
    requireBlockAccess: vi.fn(),
    requireThreadAccess: vi.fn(),
    restoreDocumentFromJSON: vi.fn(async () => new Uint8Array()),
    setCommentResolved: vi.fn(),
    threadAllows: vi.fn(async () => false),
    translateDocument: vi.fn(),
    updateDocumentState: vi.fn(async () => undefined),
    uploadAsset: vi.fn(async (documentId: string) => ({
      byteSize: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
      documentId,
      height: 1,
      id: '33333333-3333-4333-8333-333333333333',
      mimeType: 'image/png',
      sha256: 'a'.repeat(64),
      variants: [
        {
          byteSize: 3,
          height: 1,
          mimeType: 'image/png',
          name: 'full',
          sha256: 'a'.repeat(64),
          width: 1,
        },
      ],
      width: 1,
    })),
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
  assertStorageConfigured: mocks.assertStorageConfigured,
  deleteAsset: mocks.deleteAsset,
  readAsset: mocks.readAsset,
  uploadAsset: mocks.uploadAsset,
}));

vi.mock('./assets-db.js', () => ({
  getAsset: mocks.getAsset,
}));

vi.mock('./db.js', () => ({
  createDocumentFromTemplate: vi.fn(),
  createDocumentRecord: mocks.createDocumentRecord,
  deleteDocumentRecord: mocks.deleteDocumentRecord,
  documentExists: mocks.documentExists,
  getDocument: mocks.getDocument,
  getDocumentLocation: mocks.getDocumentLocation,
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
  listCommentThreadPage: mocks.listCommentThreadPage,
  listCommentReplyPage: mocks.listCommentReplyPage,
  setCommentResolved: mocks.setCommentResolved,
}));

vi.mock('./templates/access.js', () => ({
  requireBlockAccess: mocks.requireBlockAccess,
  requireThreadAccess: mocks.requireThreadAccess,
  threadAllows: mocks.threadAllows,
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
const ASSET_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ASSET_ID = '44444444-4444-4444-8444-444444444444';
const SERVICE_TOKEN = 'test-service-token';

let api: typeof import('./api.js');
let HttpError: typeof import('./types.js').HttpError;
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
  // Re-import the error class after resetting modules: `instanceof` in the
  // freshly loaded API must match the constructor these tests throw.
  ({HttpError} = await import('./types.js'));
  api = await import('./api.js');

  const accessClaims = {
    actor: {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
    bucket: 'acme',
    prefix: 'contracts/',
    role: 'commenter' as const,
  };
  mocks.requireBlockAccess.mockImplementation(
    async (
      _req: unknown,
      _hocuspocus: unknown,
      documentId: string,
      blockId: string,
    ) => ({
      blockId,
      claims: accessClaims,
      documentId,
      locked: false,
      readonly: false,
      sectionKey: 'finance',
    }),
  );
  mocks.requireThreadAccess.mockImplementation(
    async (
      _req: unknown,
      _hocuspocus: unknown,
      documentId: string,
      threadId: string,
    ) => ({
      blockId: threadId === 'thread-1' ? '' : threadId,
      claims: accessClaims,
      documentId,
      locked: false,
      readonly: false,
      sectionKey: threadId === 'thread-1' ? null : 'finance',
    }),
  );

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
  templateRoles?: Record<string, string[]>,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    bucket: 'acme',
    color: '#2563eb',
    doc: documentId,
    name: 'Ada Lovelace',
    prefix: 'contracts/',
    role,
    ...(templateRoles === undefined ? {} : {templateRoles}),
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

async function postComment(
  role: 'viewer' | 'commenter' | 'editor' | 'owner',
  body: Record<string, unknown>,
): Promise<Response> {
  return request(`/api/documents/${DOCUMENT_ID}/comments`, {
    body: JSON.stringify(body),
    headers: {
      ...bearer(await token(role)),
      'content-type': 'application/json',
    },
    method: 'POST',
  });
}

describe('real HTTP auth boundaries', () => {
  it('returns 401 for a missing document token', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}`);
    expect(response.status).toBe(401);
  });

  it('returns 404 when a token for document A accesses document B', async () => {
    const response = await request(`/api/documents/${OTHER_DOCUMENT_ID}`, {
      headers: bearer(await token('owner', DOCUMENT_ID)),
    });
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe('NoSuchKey');
  });

  it('rejects the service token on document content routes', async () => {
    const response = await request(`/api/documents/${DOCUMENT_ID}`, {
      headers: bearer(SERVICE_TOKEN),
    });
    expect(response.status).toBe(401);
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

  it('keeps whole-document writes on the base write capability', async () => {
    const sectionEditor = await token(
      'commenter',
      DOCUMENT_ID,
      {'controlled-policy': ['finance-reviewer']},
    );
    mocks.importDocumentMarkdown.mockClear();

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/markdown`,
      {
        body: JSON.stringify({markdown: '# whole document'}),
        headers: {
          ...bearer(sectionEditor),
          'content-type': 'application/json',
        },
        method: 'PUT',
      },
    );

    expect(response.status).toBe(403);
    expect(mocks.importDocumentMarkdown).not.toHaveBeenCalled();
  });

  it('routes block markdown writes through the block access helper', async () => {
    mocks.requireBlockAccess.mockClear();
    mocks.replaceBlockMarkdown.mockClear();

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/blocks/block-purpose/markdown`,
      {
        body: JSON.stringify({markdown: 'New purpose'}),
        headers: {
          ...bearer(await token('commenter')),
          'content-type': 'application/json',
        },
        method: 'PUT',
      },
    );

    expect(response.status).toBe(200);
    expect(mocks.requireBlockAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      DOCUMENT_ID,
      'block-purpose',
      'write',
    );
    expect(mocks.replaceBlockMarkdown).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
      'block-purpose',
      'New purpose',
      {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
    );
  });

  it('maps a section denial and a locked block on content routes', async () => {
    mocks.requireBlockAccess.mockRejectedValueOnce(
      new HttpError(403, 'You cannot edit this block.', 'WriteDenied'),
    );
    const denied = await request(
      `/api/documents/${DOCUMENT_ID}/blocks/block-jurisdiction/markdown`,
      {
        body: JSON.stringify({markdown: 'nope'}),
        headers: {
          ...bearer(await token('commenter')),
          'content-type': 'application/json',
        },
        method: 'PUT',
      },
    );
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({code: 'WriteDenied'});

    mocks.requireBlockAccess.mockRejectedValueOnce(
      new HttpError(409, 'This block is locked.', 'BlockLocked'),
    );
    const locked = await request(
      `/api/documents/${DOCUMENT_ID}/blocks/block-locked/markdown`,
      {
        body: JSON.stringify({markdown: 'nope'}),
        headers: {
          ...bearer(await token('owner')),
          'content-type': 'application/json',
        },
        method: 'PUT',
      },
    );
    expect(locked.status).toBe(409);
    await expect(locked.json()).resolves.toMatchObject({code: 'BlockLocked'});
  });

  it('checks the target block before appending after it', async () => {
    mocks.requireBlockAccess.mockClear();
    mocks.insertBlocks.mockClear();

    const response = await request(`/api/documents/${DOCUMENT_ID}/blocks`, {
      body: JSON.stringify({
        afterBlockId: 'block-purpose',
        markdown: 'A new paragraph',
      }),
      headers: {
        ...bearer(await token('commenter')),
        'content-type': 'application/json',
      },
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.requireBlockAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      DOCUMENT_ID,
      'block-purpose',
      'write',
    );
  });

  it('checks the block before deleting it', async () => {
    mocks.requireBlockAccess.mockClear();

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/blocks/block-purpose`,
      {
        headers: bearer(await token('commenter')),
        method: 'DELETE',
      },
    );

    expect(response.status).toBe(204);
    expect(mocks.requireBlockAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      DOCUMENT_ID,
      'block-purpose',
      'write',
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

  it('creates an image-anchored thread for a commenter', async () => {
    mocks.createCommentThread.mockClear();

    const response = await postComment('commenter', {
      assetId: ASSET_ID,
      body: 'Pin here',
      id: 'img-thread',
      x: 0.25,
      y: 0.75,
    });

    expect(response.status).toBe(201);
    expect((await response.json()).thread.anchor).toEqual({
      assetId: ASSET_ID,
      kind: 'image',
      x: 0.25,
      y: 0.75,
    });
    expect(mocks.createCommentThread).toHaveBeenCalledWith(
      DOCUMENT_ID,
      expect.objectContaining({
        assetId: ASSET_ID,
        quote: '',
        x: 0.25,
        y: 0.75,
      }),
    );
  });

  it('returns image anchors when listing threads', async () => {
    mocks.listCommentThreadPage.mockResolvedValueOnce({items: [
      {
        anchor: {assetId: ASSET_ID, kind: 'image', x: 0.1, y: 0.9},
        author: {id: 'user_123', name: 'Ada Lovelace'},
        body: 'Pin',
        createdAt: '2026-01-01T00:00:00.000Z',
        documentId: DOCUMENT_ID,
        id: 'listed-image',
        quote: '',
        replies: [],
        resolved: false,
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],nextCursor: null});

    const response = await request(`/api/documents/${DOCUMENT_ID}/comments`, {
      headers: bearer(await token('viewer')),
    });

    expect(response.status).toBe(200);
    expect((await response.json()).threads[0].anchor).toEqual({
      assetId: ASSET_ID,
      kind: 'image',
      x: 0.1,
      y: 0.9,
    });
  });

  it('keeps legacy text threads working without image fields', async () => {
    mocks.createCommentThread.mockClear();

    const response = await postComment('commenter', {
      body: 'hello',
      id: 'text-thread',
      quote: 'hello',
    });

    expect(response.status).toBe(201);
    expect((await response.json()).thread.anchor).toEqual({kind: 'text'});
    expect(mocks.createCommentThread).toHaveBeenCalledWith(
      DOCUMENT_ID,
      expect.objectContaining({quote: 'hello'}),
    );
    expect(mocks.createCommentThread.mock.calls[0]?.[1]).not.toHaveProperty(
      'assetId',
    );
  });

  it('cannot recreate a blocker by un-resolving a thread as a commenter', async () => {
    mocks.setCommentResolved.mockClear();
    mocks.setCommentResolved.mockResolvedValueOnce({
      anchor: {kind: 'text'},
      author: {id: 'user_123', name: 'Ada Lovelace'},
      blockId: null,
      blocking: false,
      blockingMarkedAt: null,
      blockingMarkedBy: null,
      body: 'Resolved earlier',
      createdAt: '2026-01-01T00:00:00.000Z',
      documentId: DOCUMENT_ID,
      id: 'thread-1',
      quote: 'Resolved earlier',
      replies: [],
      resolved: false,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/comments/thread-1`,
      {
        body: JSON.stringify({resolved: false}),
        headers: {
          ...bearer(await token('commenter')),
          'content-type': 'application/json',
        },
        method: 'PATCH',
      },
    );

    expect(response.status).toBe(200);
    expect((await response.json()).thread.blocking).toBe(false);
    expect(mocks.setCommentResolved).toHaveBeenCalledWith({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      resolved: false,
      actor: {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
      canClearBlocking: false,
    });
  });

  it('grants clear-blocking authority only with review capability', async () => {
    mocks.setCommentResolved.mockClear();
    mocks.threadAllows
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    mocks.setCommentResolved.mockResolvedValue({
      anchor: {kind: 'text'},
      author: {id: 'user_123', name: 'Ada Lovelace'},
      blockId: null,
      blocking: false,
      blockingMarkedAt: null,
      blockingMarkedBy: 'user_123',
      body: 'Resolved',
      createdAt: '2026-01-01T00:00:00.000Z',
      documentId: DOCUMENT_ID,
      id: 'thread-1',
      quote: 'Resolved',
      replies: [],
      resolved: true,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const commenter = await request(
      `/api/documents/${DOCUMENT_ID}/comments/thread-1`,
      {
        body: JSON.stringify({resolved: true}),
        headers: {
          ...bearer(await token('commenter')),
          'content-type': 'application/json',
        },
        method: 'PATCH',
      },
    );
    expect(commenter.status).toBe(200);
    expect(mocks.setCommentResolved).toHaveBeenLastCalledWith(
      expect.objectContaining({canClearBlocking: false}),
    );

    const owner = await request(
      `/api/documents/${DOCUMENT_ID}/comments/thread-1`,
      {
        body: JSON.stringify({resolved: true}),
        headers: {
          ...bearer(await token('owner')),
          'content-type': 'application/json',
        },
        method: 'PATCH',
      },
    );
    expect(owner.status).toBe(200);
    expect(mocks.setCommentResolved).toHaveBeenLastCalledWith(
      expect.objectContaining({canClearBlocking: true}),
    );
  });

  it('grants delete-blocking authority only with review capability', async () => {
    mocks.deleteCommentThread.mockClear();
    mocks.threadAllows
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    mocks.deleteCommentThread.mockResolvedValue(true);

    const commenter = await request(
      `/api/documents/${DOCUMENT_ID}/comments/thread-1`,
      {
        headers: bearer(await token('commenter')),
        method: 'DELETE',
      },
    );
    expect(commenter.status).toBe(204);
    expect(mocks.deleteCommentThread).toHaveBeenLastCalledWith({
      documentId: DOCUMENT_ID,
      threadId: 'thread-1',
      actor: {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
      canDeleteBlocking: false,
    });

    const owner = await request(
      `/api/documents/${DOCUMENT_ID}/comments/thread-1`,
      {
        headers: bearer(await token('owner')),
        method: 'DELETE',
      },
    );
    expect(owner.status).toBe(204);
    expect(mocks.deleteCommentThread).toHaveBeenLastCalledWith(
      expect.objectContaining({canDeleteBlocking: true}),
    );
  });

  it('stores a block association when the block is live', async () => {
    mocks.createCommentThread.mockClear();
    mocks.listBlocks.mockClear().mockResolvedValueOnce([
      {id: 'block-purpose', index: 0, text: 'Purpose', type: 'heading'},
    ]);

    const response = await postComment('commenter', {
      blockId: 'block-purpose',
      body: 'Please cite this',
      id: 'block-thread',
      quote: 'Please cite this',
    });

    expect(response.status).toBe(201);
    expect(mocks.listBlocks).toHaveBeenCalledWith(
      expect.anything(),
      DOCUMENT_ID,
    );
    expect(mocks.createCommentThread).toHaveBeenCalledWith(
      DOCUMENT_ID,
      expect.objectContaining({blockId: 'block-purpose'}),
    );
  });

  it('rejects an unknown block association with 422', async () => {
    mocks.createCommentThread.mockClear();
    mocks.listBlocks.mockClear().mockResolvedValueOnce([]);

    const response = await postComment('commenter', {
      blockId: 'block-missing',
      body: 'Please cite this',
      id: 'unknown-block',
      quote: 'Please cite this',
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      code: 'BlockNotFound',
    });
    expect(mocks.createCommentThread).not.toHaveBeenCalled();
  });

  it.each([
    [
      'x above 1',
      {assetId: ASSET_ID, x: 1.1, y: 0.5},
    ],
    [
      'y below 0',
      {assetId: ASSET_ID, x: 0.5, y: -0.1},
    ],
    [
      'non-numeric x',
      {assetId: ASSET_ID, x: '0.5', y: 0.5},
    ],
    [
      'null y',
      {assetId: ASSET_ID, x: 0.5, y: null},
    ],
    [
      'missing y',
      {assetId: ASSET_ID, x: 0.5},
    ],
    [
      'coordinates without an asset',
      {x: 0.5, y: 0.5},
    ],
    [
      'non-uuid asset',
      {assetId: 'not-a-uuid', x: 0.5, y: 0.5},
    ],
  ] as const)('rejects invalid image anchors: %s', async (_name, anchor) => {
    mocks.createCommentThread.mockClear();

    const response = await postComment('commenter', {
      body: 'bad anchor',
      id: 'bad-anchor',
      ...anchor,
    });

    expect(response.status).toBe(400);
    expect(mocks.createCommentThread).not.toHaveBeenCalled();
  });

  it('rejects an asset from another document with 404', async () => {
    mocks.createCommentThread.mockClear();
    mocks.getAsset.mockClear();

    const response = await postComment('commenter', {
      assetId: OTHER_ASSET_ID,
      body: 'cross-document',
      id: 'cross-doc',
      x: 0.5,
      y: 0.5,
    });

    expect(response.status).toBe(404);
    expect(mocks.getAsset).toHaveBeenCalledWith(
      DOCUMENT_ID,
      OTHER_ASSET_ID,
    );
    expect(mocks.createCommentThread).not.toHaveBeenCalled();
  });

  it('forbids viewers from creating image annotations', async () => {
    mocks.createCommentThread.mockClear();
    mocks.getAsset.mockClear();

    const response = await postComment('viewer', {
      assetId: ASSET_ID,
      body: 'viewer pin',
      id: 'viewer-image',
      x: 0.5,
      y: 0.5,
    });

    expect(response.status).toBe(403);
    expect(mocks.getAsset).not.toHaveBeenCalled();
    expect(mocks.createCommentThread).not.toHaveBeenCalled();
  });

  it('serves asset bytes to viewers with the required immutable headers', async () => {
    const assetId = '33333333-3333-4333-8333-333333333333';
    const response = await request(
      `/api/documents/${DOCUMENT_ID}/assets/${assetId}`,
      {headers: bearer(await token('viewer'))},
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-length')).toBe('3');
    expect(response.headers.get('etag')).toBe(`"${'a'.repeat(64)}"`);
    expect(response.headers.get('cache-control')).toBe(
      'private, max-age=3600, immutable',
    );
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(
      Buffer.from('png'),
    );
  });

  it('serves the requested asset variant and defaults to full', async () => {
    const assetId = '33333333-3333-4333-8333-333333333333';
    mocks.readAsset.mockClear();

    const full = await request(
      `/api/documents/${DOCUMENT_ID}/assets/${assetId}`,
      {headers: bearer(await token('viewer'))},
    );
    expect(full.status).toBe(200);
    expect(Buffer.from(await full.arrayBuffer())).toEqual(Buffer.from('png'));
    expect(mocks.readAsset).toHaveBeenLastCalledWith(
      DOCUMENT_ID,
      assetId,
      'full',
    );

    const thumb = await request(
      `/api/documents/${DOCUMENT_ID}/assets/${assetId}?variant=thumb`,
      {headers: bearer(await token('viewer'))},
    );
    expect(thumb.status).toBe(200);
    expect(thumb.headers.get('content-type')).toBe('image/png');
    expect(thumb.headers.get('etag')).toBe(`"${'a'.repeat(64)}"`);
    expect(Buffer.from(await thumb.arrayBuffer())).toEqual(
      Buffer.from('thumb'),
    );
    expect(mocks.readAsset).toHaveBeenLastCalledWith(
      DOCUMENT_ID,
      assetId,
      'thumb',
    );
  });

  it('rejects unknown asset variants with 400', async () => {
    const assetId = '33333333-3333-4333-8333-333333333333';
    mocks.readAsset.mockClear();

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/assets/${assetId}?variant=original`,
      {headers: bearer(await token('viewer'))},
    );

    expect(response.status).toBe(400);
    expect(mocks.readAsset).not.toHaveBeenCalled();
  });

  it('returns 404 when the requested asset variant is missing', async () => {
    const assetId = '33333333-3333-4333-8333-333333333333';
    mocks.readAsset.mockRejectedValueOnce(new AssetNotFoundError());

    const response = await request(
      `/api/documents/${DOCUMENT_ID}/assets/${assetId}?variant=medium`,
      {headers: bearer(await token('viewer'))},
    );

    expect(response.status).toBe(404);
  });

  it('requires write capability for asset upload and delete', async () => {
    mocks.uploadAsset.mockClear();
    const viewerUpload = await request(
      `/api/documents/${DOCUMENT_ID}/assets`,
      {
        body: Buffer.from('png'),
        headers: {
          ...bearer(await token('viewer')),
          'content-type': 'application/octet-stream',
        },
        method: 'POST',
      },
    );
    expect(viewerUpload.status).toBe(403);
    expect(mocks.uploadAsset).not.toHaveBeenCalled();

    const editorUpload = await request(
      `/api/documents/${DOCUMENT_ID}/assets`,
      {
        body: Buffer.from('png'),
        headers: {
          ...bearer(await token('editor')),
          'content-type': 'application/octet-stream',
        },
        method: 'POST',
      },
    );
    expect(editorUpload.status).toBe(201);
    expect(mocks.uploadAsset).toHaveBeenCalledWith(
      DOCUMENT_ID,
      Buffer.from('png'),
      'user_123',
    );

    const viewerDelete = await request(
      `/api/documents/${DOCUMENT_ID}/assets/33333333-3333-4333-8333-333333333333`,
      {
        headers: bearer(await token('viewer')),
        method: 'DELETE',
      },
    );
    expect(viewerDelete.status).toBe(403);

    const editorDelete = await request(
      `/api/documents/${DOCUMENT_ID}/assets/33333333-3333-4333-8333-333333333333`,
      {
        headers: bearer(await token('editor')),
        method: 'DELETE',
      },
    );
    expect(editorDelete.status).toBe(204);
    expect(mocks.deleteAsset).toHaveBeenCalledWith(
      DOCUMENT_ID,
      '33333333-3333-4333-8333-333333333333',
    );
  });

  it('maps unsupported images to 415 and oversized assets to 413', async () => {
    mocks.uploadAsset.mockRejectedValueOnce(new UnsupportedImageError());
    const unsupported = await request(
      `/api/documents/${DOCUMENT_ID}/assets`,
      {
        body: Buffer.from('not an image'),
        headers: {
          ...bearer(await token('editor')),
          'content-type': 'application/octet-stream',
        },
        method: 'POST',
      },
    );
    expect(unsupported.status).toBe(415);

    mocks.uploadAsset.mockRejectedValueOnce(new AssetTooLargeError());
    const oversized = await request(
      `/api/documents/${DOCUMENT_ID}/assets`,
      {
        body: Buffer.from('large'),
        headers: {
          ...bearer(await token('editor')),
          'content-type': 'application/octet-stream',
        },
        method: 'POST',
      },
    );
    expect(oversized.status).toBe(413);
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

  it('returns the caller role from the access endpoint', async () => {
    const viewer = await request(`/api/documents/${DOCUMENT_ID}/access`, {
      headers: bearer(await token('viewer')),
    });
    expect(viewer.status).toBe(200);
    expect(await viewer.json()).toEqual({role: 'viewer'});

    const editor = await request(`/api/documents/${DOCUMENT_ID}/access`, {
      headers: bearer(await token('editor')),
    });
    expect(editor.status).toBe(200);
    expect(await editor.json()).toEqual({role: 'editor'});

    const owner = await request(`/api/documents/${DOCUMENT_ID}/access`, {
      headers: bearer(await token('owner')),
    });
    expect(owner.status).toBe(200);
    expect(await owner.json()).toEqual({role: 'owner'});

    const unauthenticated = await request(
      `/api/documents/${DOCUMENT_ID}/access`,
    );
    expect(unauthenticated.status).toBe(401);
  });
});
