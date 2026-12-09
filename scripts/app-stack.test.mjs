import assert from 'node:assert/strict';
import {test} from 'node:test';
import {checkDependencies, waitForAppReadiness} from './app-stack.mjs';

test('waits for the BFF and JWKS before websocket readiness', async () => {
  const calls = [];
  await waitForAppReadiness({
    apiPort: 3000, wsHealthPort: 1235, bffOrigin: 'http://localhost:8088',
    waitForHttp: async (url) => { calls.push(url); },
  });
  assert.deepEqual(calls.map((url) => new URL(url).pathname), [
    '/api/health', '/healthz', '/.well-known/jwks.json', '/ws/ready',
  ]);
});

test('missing Dex fails with an actionable dependency message', async () => {
  await assert.rejects(
    () => checkDependencies({
      DATABASE_URL: 'postgres://127.0.0.1:1/x',
      REDIS_URL: 'redis://127.0.0.1:1',
      OIDC_ISSUER: 'http://127.0.0.1:1/dex',
      OPENBAO_ADDR: 'http://127.0.0.1:1',
      S3_ENDPOINT: 'http://127.0.0.1:1',
    }),
    /mise run up/,
  );
});
