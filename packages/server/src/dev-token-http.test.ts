import type {Server} from 'node:http';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';

const mocks = vi.hoisted(() => ({
  getDocumentLocation: vi.fn(async (id: string) =>
    id === '11111111-1111-4111-8111-111111111111'
      ? {bucket: 'acme', id, key: 'contracts/2026/msa'}
      : null,
  ),
}));

vi.mock('./db.js', () => ({
  createDocumentFromTemplate: vi.fn(),
  createDocumentRecord: vi.fn(),
  deleteDocumentRecord: vi.fn(),
  getDocument: vi.fn(),
  getDocumentLocation: mocks.getDocumentLocation,
  moveDocumentRecord: vi.fn(),
  pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
  renameDocument: vi.fn(),
}));

let api: typeof import('./api.js');
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'dev';
  process.env.ENCRYPTION_PROVIDER = 'local';
  process.env.STORAGE_PROVIDER = 'local';

  vi.resetModules();
  api = await import('./api.js');
  const app = api.createApi({} as never, {} as never);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

async function mint(body: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}/api/dev/token`, {
    body: JSON.stringify(body),
    headers: {'content-type': 'application/json'},
    method: 'POST',
  });
}

describe('POST /api/dev/token', () => {
  it('mints a document token with the document bucket and parent prefix', async () => {
    const response = await mint({
      documentId: DOCUMENT_ID,
      role: 'owner',
    });
    expect(response.status).toBe(200);
    const {token} = (await response.json()) as {token: string};
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({
      bucket: 'acme',
      doc: DOCUMENT_ID,
      prefix: 'contracts/2026/',
      role: 'owner',
    });
  });

  it('mints a scope token', async () => {
    const response = await mint({
      bucket: 'acme',
      prefix: 'contracts/',
      role: 'viewer',
    });
    expect(response.status).toBe(200);
    const {token} = (await response.json()) as {token: string};
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload).toMatchObject({
      bucket: 'acme',
      prefix: 'contracts/',
      role: 'viewer',
    });
    expect(payload.doc).toBeUndefined();
  });

  it('includes host-signed template roles for section grants', async () => {
    const response = await mint({
      bucket: 'acme',
      prefix: 'contracts/',
      role: 'commenter',
      templateRoles: {'controlled-policy': ['finance-reviewer']},
    });
    expect(response.status).toBe(200);
    const {token} = (await response.json()) as {token: string};
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(payload.templateRoles).toEqual({
      'controlled-policy': ['finance-reviewer'],
    });
  });

  it('rejects malformed template roles', async () => {
    const response = await mint({
      bucket: 'acme',
      prefix: 'contracts/',
      role: 'commenter',
      templateRoles: {'controlled-policy': ['Finance Reviewer']},
    });
    expect(response.status).toBe(400);
  });

  it('rejects both targets and a request with neither target', async () => {
    expect(
      (
        await mint({
          bucket: 'acme',
          documentId: DOCUMENT_ID,
          role: 'owner',
        })
      ).status,
    ).toBe(400);
    expect((await mint({role: 'owner'})).status).toBe(400);
  });

  it('returns 404 for an unknown document target', async () => {
    const response = await mint({
      documentId: '22222222-2222-4222-8222-222222222222',
      role: 'owner',
    });
    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe('NoSuchKey');
  });
});
