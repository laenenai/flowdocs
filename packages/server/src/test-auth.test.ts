import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {config as loadEnv} from 'dotenv';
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

it('blocks a stale .env from backfilling removed dev variables', () => {
  process.env.AUTH_MODE = 'dev';
  process.env.ALLOW_UNSAFE_PUBLIC_DEV_AUTH = 'true';
  process.env.AUTH_SERVICE_TOKEN = 'stale-token';
  installTestAuthEnvironment();

  expect(process.env.AUTH_MODE).toBe('');
  expect(process.env.ALLOW_UNSAFE_PUBLIC_DEV_AUTH).toBe('');
  expect(process.env.AUTH_SERVICE_TOKEN).toBe('');

  const dir = mkdtempSync(path.join(tmpdir(), 'flowdoc-stale-env-'));
  try {
    const file = path.join(dir, '.env');
    writeFileSync(
      file,
      'AUTH_MODE=dev\nALLOW_UNSAFE_PUBLIC_DEV_AUTH=true\nAUTH_SERVICE_TOKEN=stale-token\n',
    );
    loadEnv({override: false, path: file, quiet: true});
  } finally {
    rmSync(dir, {force: true, recursive: true});
  }

  expect(process.env.AUTH_MODE).toBe('');
  expect(process.env.ALLOW_UNSAFE_PUBLIC_DEV_AUTH).toBe('');
  expect(process.env.AUTH_SERVICE_TOKEN).toBe('');
  expect(testAuthEnv()).toMatchObject({
    ALLOW_UNSAFE_PUBLIC_DEV_AUTH: '',
    AUTH_MODE: '',
    AUTH_SERVICE_TOKEN: '',
  });
});
