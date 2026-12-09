import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync, statSync} from 'node:fs';
import {importSPKI, jwtVerify} from 'jose';
import {createTokenIssuer} from './token-issuer.mjs';

test('writes a keypair and mints verifiable tokens', async () => {
  const issuer = await createTokenIssuer({ttlSeconds: 60});
  try {
    assert.match(issuer.env().AUTH_PUBLIC_KEY_FILE, /public\.pem$/);
    assert.equal(statSync(issuer.privateKeyFile).mode & 0o777, 0o600);
    const token = await issuer.mint({bucket: 'acme', role: 'editor', actor: {id: 'a', name: 'Ada'}});
    const key = await importSPKI(readFileSync(issuer.env().AUTH_PUBLIC_KEY_FILE, 'utf8'), 'Ed25519');
    const {payload} = await jwtVerify(token, key, {issuer: issuer.issuer, audience: issuer.audience});
    assert.equal(payload.role, 'editor');
    assert.equal(payload.bucket, 'acme');
  } finally {
    issuer.cleanup();
  }
});

test('refuses a TTL above 900 seconds', async () => {
  await assert.rejects(() => createTokenIssuer({ttlSeconds: 901}), /900/);
});
