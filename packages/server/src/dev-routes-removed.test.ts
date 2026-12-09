import {beforeAll, expect, it} from 'vitest';
import {installTestAuthEnvironment, ownerToken} from './test-auth.test-helpers.js';

let app: import('express').Express;
beforeAll(async () => {
  installTestAuthEnvironment();
  const {vi} = await import('vitest');
  vi.resetModules();
  const {createApi} = await import('./api.js');
  app = createApi({} as never, {} as never);
});

it('returns 404 for the removed dev routes with and without a token', async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const {port} = server.address() as import('node:net').AddressInfo;
  try {
    for (const token of ['', await ownerToken()]) {
      for (const path of ['/api/dev/token', '/api/auth/config']) {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: path.endsWith('token') ? 'POST' : 'GET',
          headers: token ? {authorization: `Bearer ${token}`} : {},
        });
        expect(response.status).toBe(404);
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
