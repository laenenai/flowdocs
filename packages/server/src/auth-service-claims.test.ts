import {readFile} from 'node:fs/promises';
import {importPKCS8, SignJWT} from 'jose';
import {beforeAll, expect, it} from 'vitest';
import {
  installTestAuthEnvironment, mintTestToken, testAuthEnv,
} from './test-auth.test-helpers.js';

let auth: typeof import('./auth.js');
let authRequest: typeof import('./auth-request.js');

beforeAll(async () => {
  installTestAuthEnvironment();
  const {vi} = await import('vitest');
  vi.resetModules();
  auth = await import('./auth.js');
  authRequest = await import('./auth-request.js');
});

// Bypasses auth-sign's own validation to prove the verifier independently
// rejects the same shapes an issuer mistake could produce.
async function rawToken(payload: Record<string, unknown>) {
  const env = testAuthEnv();
  const key = await importPKCS8(
    await readFile(env.TEST_AUTH_PRIVATE_KEY_FILE!, 'utf8'),
    'Ed25519',
  );
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({bucket: 'acme', name: 'Ada', prefix: '', ...payload})
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject('raw')
    .setIssuer(env.AUTH_ISSUER!)
    .setAudience(env.AUTH_AUDIENCE!)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + 300)
    .sign(key);
}

it('accepts a service admin token and widens only collection scope', async () => {
  const token = await mintTestToken({role: 'owner', service: true, admin: true});
  const req = {headers: {authorization: `Bearer ${token}`}} as never;
  const scope = await auth.resolveScopeAccess(req, 'other');
  expect(scope).toMatchObject({admin: true, service: true, bucket: 'other', prefix: ''});
});

it('does not let a normal owner token list another bucket', async () => {
  const token = await mintTestToken({role: 'owner'});
  const req = {headers: {authorization: `Bearer ${token}`}} as never;
  await expect(auth.resolveScopeAccess(req, 'other'))
    .rejects.toThrow('not valid for this bucket');
});

it('rejects admin without service at verification', async () => {
  await expect(authRequest.verifyAccessToken(await rawToken({role: 'owner', admin: true})))
    .rejects.toThrow('Invalid or expired');
});

it('rejects non-boolean service/admin and admin viewer tokens', async () => {
  await expect(authRequest.verifyAccessToken(await rawToken({role: 'owner', service: 'true'})))
    .rejects.toThrow('Invalid or expired');
  await expect(authRequest.verifyAccessToken(
    await rawToken({role: 'viewer', service: true, admin: true}),
  )).rejects.toThrow('Invalid or expired');
});

it('service without admin is not an independent privacy administrator', async () => {
  const token = await mintTestToken({role: 'owner', service: true});
  const req = {headers: {authorization: `Bearer ${token}`}} as never;
  await expect(auth.resolveScopeAccess(req)).resolves.toMatchObject({service: true, admin: false});
});
