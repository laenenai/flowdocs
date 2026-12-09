// Interim Task 9 coverage: the suite boots JWT-only, so the dev token route
// is no longer mounted. Task 13 deletes this file together with the route and
// replaces it with the full removed-route matrix.
import type {Server} from 'node:http';

import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

vi.mock('./db.js', () => ({
  createDocumentFromTemplate: vi.fn(),
  createDocumentRecord: vi.fn(),
  deleteDocumentRecord: vi.fn(),
  getDocument: vi.fn(),
  getDocumentLocation: vi.fn(async () => null),
  moveDocumentRecord: vi.fn(),
  pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
  renameDocument: vi.fn(),
}));

let api: typeof import('./api.js');
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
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

describe('dev auth routes under the JWT test suite', () => {
  it('does not mount the dev token route', async () => {
    const response = await fetch(`${baseUrl}/api/dev/token`, {
      body: JSON.stringify({bucket: 'acme', role: 'owner'}),
      headers: {'content-type': 'application/json'},
      method: 'POST',
    });
    expect(response.status).toBe(404);
  });

  it('reports jwt mode without exposing a token', async () => {
    const response = await fetch(`${baseUrl}/api/auth/config`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({mode: 'jwt'});
  });
});
