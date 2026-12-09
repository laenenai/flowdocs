import {readFileSync} from 'node:fs';
import {importSPKI} from 'jose';
import {describe, expect, it} from 'vitest';
import {createJwtVerifier} from './auth-jwt.js';
import {
  adminToken, installTestAuthEnvironment, mintTestToken,
  testAuthEnv, testPublicKeyPem,
} from './test-auth.test-helpers.js';

installTestAuthEnvironment();

it('installs a per-process public key', () => {
  const env = testAuthEnv();
  expect(env.AUTH_PUBLIC_KEY_FILE).toContain(`${process.pid}`);
  expect(readFileSync(env.AUTH_PUBLIC_KEY_FILE!, 'utf8')).toBe(testPublicKeyPem());
});

it('mints tokens accepted by the real verifier', async () => {
  const verifier = createJwtVerifier({
    audience: testAuthEnv().AUTH_AUDIENCE!,
    issuer: testAuthEnv().AUTH_ISSUER!,
    key: await importSPKI(testPublicKeyPem(), 'Ed25519'),
  });
  await expect(verifier(await mintTestToken({role: 'editor'})))
    .resolves.toMatchObject({role: 'editor', bucket: 'acme'});
});

it('mints service and admin tokens', async () => {
  await expect(adminToken()).resolves.toEqual(expect.any(String));
});

it('is idempotent within a worker', () => {
  const first = testAuthEnv().AUTH_PUBLIC_KEY_FILE;
  installTestAuthEnvironment();
  expect(testAuthEnv().AUTH_PUBLIC_KEY_FILE).toBe(first);
});

it('refuses a TTL above 900 seconds', async () => {
  await expect(mintTestToken({expiresInSeconds: 901}))
    .rejects.toThrow('must not exceed 900 seconds');
});
