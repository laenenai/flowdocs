import {generateKeyPairSync} from 'node:crypto';
import {importSPKI} from 'jose';
import {describe, expect, it} from 'vitest';
import {accessTokenClaims, signAccessToken} from './auth-sign.js';
import {createJwtVerifier} from './auth-jwt.js';

const {publicKey, privateKey} = generateKeyPairSync('ed25519');
const publicPem = publicKey.export({type: 'spki', format: 'pem'}).toString();

async function verify(token: string) {
  return createJwtVerifier({
    audience: 'flowdoc-test',
    issuer: 'https://issuer.test.flowdoc.invalid',
    key: await importSPKI(publicPem, 'Ed25519'),
  })(token);
}

it('signs claims the production verifier accepts', async () => {
  const token = await signAccessToken({
    actor: {id: 'user_1', name: 'Ada Lovelace', color: '#2563eb'},
    bucket: 'acme',
    prefix: 'contracts/',
    role: 'editor',
    issuer: 'https://issuer.test.flowdoc.invalid',
    audience: 'flowdoc-test',
  }, privateKey);
  await expect(verify(token)).resolves.toMatchObject({
    bucket: 'acme', prefix: 'contracts/', role: 'editor',
    actor: {id: 'user_1', name: 'Ada Lovelace', color: '#2563eb'},
  });
});

it('refuses TTLs above the 900-second server cap', () => {
  expect(() => accessTokenClaims({
    actor: {id: 'u', name: 'U'}, bucket: 'acme', role: 'owner',
    issuer: 'i', audience: 'a', ttlSeconds: 901,
  })).toThrow('must not exceed 900 seconds');
});

it('rejects admin without service and admin with a non-owner role', () => {
  expect(() => accessTokenClaims({
    actor: {id: 'u', name: 'U'}, bucket: 'acme', role: 'owner',
    issuer: 'i', audience: 'a', admin: true,
  })).toThrow('admin requires service');
  expect(() => accessTokenClaims({
    actor: {id: 'u', name: 'U'}, bucket: 'acme', role: 'viewer',
    issuer: 'i', audience: 'a', service: true, admin: true,
  })).toThrow('admin tokens must be owner tokens');
});

it('emits the service and admin claims together', () => {
  expect(accessTokenClaims({
    actor: {id: 'svc', name: 'Service'}, bucket: 'default', role: 'owner',
    issuer: 'i', audience: 'a', service: true, admin: true,
  })).toMatchObject({service: true, admin: true, role: 'owner'});
});
