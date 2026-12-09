import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';

import {afterEach, expect, it} from 'vitest';

import {createAuthVerifierProbe} from './auth-readiness.js';

type JwksResponse = {status: number; body: unknown};

const openServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((close) => close()));
});

async function jwksServer(getResponse: () => JwksResponse): Promise<{
  url: string;
  requests: () => number;
}> {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    const {status, body} = getResponse();
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;
  openServers.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  return {
    url: `http://127.0.0.1:${port}/jwks`,
    requests: () => requests,
  };
}

const ED25519_JWKS = {
  keys: [{kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo'}],
};

it('accepts a JWKS with at least one Ed25519 OKP key', async () => {
  const server = await jwksServer(() => ({status: 200, body: ED25519_JWKS}));
  const probe = createAuthVerifierProbe({jwksUrl: server.url});
  await expect(probe()).resolves.toBe(true);
});

it('fails closed for non-200, malformed, or RSA-only JWKS', async () => {
  const cases: JwksResponse[] = [
    {status: 503, body: ED25519_JWKS},
    {status: 200, body: {}},
    {status: 200, body: {keys: [{kty: 'RSA', n: 'x', e: 'AQAB'}]}},
  ];
  for (const response of cases) {
    const server = await jwksServer(() => response);
    const probe = createAuthVerifierProbe({jwksUrl: server.url});
    await expect(probe(), JSON.stringify(response)).resolves.toBe(false);
  }
});

it('caches success for 30 seconds and failure for 5 seconds', async () => {
  let now = 1_000;
  const success = await jwksServer(() => ({status: 200, body: ED25519_JWKS}));
  const successProbe = createAuthVerifierProbe({
    jwksUrl: success.url,
    now: () => now,
  });
  await expect(successProbe()).resolves.toBe(true);
  now += 29_999;
  await expect(successProbe()).resolves.toBe(true);
  expect(success.requests()).toBe(1);
  now += 1;
  await expect(successProbe()).resolves.toBe(true);
  expect(success.requests()).toBe(2);

  now = 2_000;
  const failure = await jwksServer(() => ({status: 503, body: {}}));
  const failureProbe = createAuthVerifierProbe({
    jwksUrl: failure.url,
    now: () => now,
  });
  await expect(failureProbe()).resolves.toBe(false);
  now += 4_999;
  await expect(failureProbe()).resolves.toBe(false);
  expect(failure.requests()).toBe(1);
  now += 1;
  await expect(failureProbe()).resolves.toBe(false);
  expect(failure.requests()).toBe(2);
});

it('recovers after JWKS rotates to an Ed25519 key', async () => {
  let now = 5_000;
  let body: unknown = {keys: [{kty: 'RSA', n: 'x', e: 'AQAB'}]};
  const server = await jwksServer(() => ({status: 200, body}));
  const probe = createAuthVerifierProbe({jwksUrl: server.url, now: () => now});

  await expect(probe()).resolves.toBe(false);
  body = ED25519_JWKS;
  now += 4_999;
  await expect(probe()).resolves.toBe(false);
  expect(server.requests()).toBe(1);
  now += 1;
  await expect(probe()).resolves.toBe(true);
  expect(server.requests()).toBe(2);
});

it('treats key-file mode as ready after the startup parse', async () => {
  const probe = createAuthVerifierProbe({publicKeyFile: '/tmp/public.pem'});
  await expect(probe()).resolves.toBe(true);
});
