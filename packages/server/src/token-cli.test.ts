import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {importSPKI} from 'jose';
import {afterEach, expect, it} from 'vitest';
import {createJwtVerifier} from './auth-jwt.js';
import {runTokenCli} from './token-cli.js';

const dirs: string[] = [];
function keyPair() {
  const dir = mkdtempSync(path.join(tmpdir(), 'flowdoc-token-cli-'));
  dirs.push(dir);
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const privateFile = path.join(dir, 'private.pem');
  const publicFile = path.join(dir, 'public.pem');
  writeFileSync(privateFile, privateKey.export({type: 'pkcs8', format: 'pem'}));
  writeFileSync(publicFile, publicKey.export({type: 'spki', format: 'pem'}));
  return {privateFile, publicFile};
}
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, {force: true, recursive: true})));

it('mints a token accepted by the verifier', async () => {
  const {privateFile, publicFile} = keyPair();
  let out = '';
  await runTokenCli([
    '--bucket', 'acme', '--role', 'editor', '--name', 'Ada',
    '--issuer', 'https://issuer.test', '--audience', 'flowdoc-test',
    '--signing-key-file', privateFile,
  ], {stdout: (line) => { out = line; }});
  const verify = createJwtVerifier({
    audience: 'flowdoc-test', issuer: 'https://issuer.test',
    key: await importSPKI(readFileSync(publicFile, 'utf8'), 'Ed25519'),
  });
  await expect(verify(out.trim())).resolves.toMatchObject({bucket: 'acme', role: 'editor'});
});

it('rejects --ttl above 15m and --admin without --service', async () => {
  const {privateFile} = keyPair();
  await expect(runTokenCli(['--name', 'Ada', '--ttl', '16m', '--signing-key-file', privateFile]))
    .rejects.toThrow('15m');
  await expect(runTokenCli(['--name', 'Ada', '--admin', '--signing-key-file', privateFile]))
    .rejects.toThrow(/requires .*service/);
});
