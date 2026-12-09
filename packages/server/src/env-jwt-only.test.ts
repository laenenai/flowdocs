import {beforeEach, expect, it, vi} from 'vitest';

const BASE = {
  NODE_ENV: 'test',
  AUTH_ISSUER: 'https://issuer.test.flowdoc.invalid',
  AUTH_AUDIENCE: 'flowdoc-test',
  AUTH_PUBLIC_KEY_FILE: '/tmp/public.pem',
};

async function load(overrides: Record<string, string>) {
  vi.resetModules();
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, BASE, overrides);
  return import('./env.js');
}

beforeEach(() => vi.resetModules());

it('refuses AUTH_MODE=dev and AUTH_MODE=jwt', async () => {
  await expect(load({AUTH_MODE: 'dev'})).rejects.toThrow('AUTH_MODE was removed');
  await expect(load({AUTH_MODE: 'jwt'})).rejects.toThrow('AUTH_MODE was removed');
});

it('refuses the removed unsafe flag and static service token', async () => {
  await expect(load({ALLOW_UNSAFE_PUBLIC_DEV_AUTH: 'true'}))
    .rejects.toThrow('ALLOW_UNSAFE_PUBLIC_DEV_AUTH no longer has any effect');
  await expect(load({AUTH_SERVICE_TOKEN: 'legacy'}))
    .rejects.toThrow('AUTH_SERVICE_TOKEN was replaced');
});

it('requires exactly one key source and a non-empty issuer', async () => {
  await expect(load({AUTH_JWKS_URL: 'https://issuer.example/jwks'}))
    .rejects.toThrow('mutually exclusive');
  await expect(load({AUTH_PUBLIC_KEY_FILE: ''}))
    .rejects.toThrow('AUTH_JWKS_URL or AUTH_PUBLIC_KEY_FILE');
  await expect(load({AUTH_ISSUER: ' '})).rejects.toThrow('AUTH_ISSUER is required');
});

it('defaults the bind hosts to loopback and the audience to lexical-collab', async () => {
  const {env} = await load({AUTH_AUDIENCE: ''});
  expect(env.API_BIND_HOST).toBe('127.0.0.1');
  expect(env.COLLAB_BIND_HOST).toBe('127.0.0.1');
  expect(env.AUTH_AUDIENCE).toBe('lexical-collab');
  expect(env.AUTH_DISABLE_COLLECTION_ROUTES).toBe(false);
});
