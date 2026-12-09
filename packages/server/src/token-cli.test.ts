import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {decodeJwt, importSPKI} from 'jose';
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

const DOCUMENT = '11111111-1111-1111-1111-111111111111';

it('rejects --document combined with an unverifiable bucket or prefix', async () => {
  const {privateFile} = keyPair();
  await expect(runTokenCli([
    '--name', 'Ada', '--document', DOCUMENT, '--bucket', 'acme',
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}})).rejects.toThrow('--document cannot be combined with --bucket');
  await expect(runTokenCli([
    '--name', 'Ada', '--document', DOCUMENT, '--prefix', 'contracts/',
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}})).rejects.toThrow('--document cannot be combined with --prefix');
});

it('mints document-only and scope-only tokens', async () => {
  const {privateFile} = keyPair();
  let out = '';
  await runTokenCli([
    '--name', 'Ada', '--document', DOCUMENT,
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}, stdout: (line) => { out = line; }});
  expect(decodeJwt(out)).toMatchObject({doc: DOCUMENT, bucket: 'default', prefix: ''});

  out = '';
  await runTokenCli([
    '--name', 'Ada', '--bucket', 'acme', '--prefix', 'contracts/',
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}, stdout: (line) => { out = line; }});
  const claims = decodeJwt(out);
  expect(claims).toMatchObject({bucket: 'acme', prefix: 'contracts/'});
  expect(claims.doc).toBeUndefined();
});

it('defaults the audience to lexical-collab and honors an explicit override', async () => {
  const {privateFile, publicFile} = keyPair();
  const key = await importSPKI(readFileSync(publicFile, 'utf8'), 'Ed25519');
  let out = '';
  await runTokenCli([
    '--bucket', 'acme', '--name', 'Ada', '--issuer', 'https://issuer.test',
    '--signing-key-file', privateFile,
  ], {env: {}, stdout: (line) => { out = line; }});
  await expect(createJwtVerifier({
    audience: 'lexical-collab', issuer: 'https://issuer.test', key,
  })(out)).resolves.toMatchObject({bucket: 'acme'});

  out = '';
  await runTokenCli([
    '--bucket', 'acme', '--name', 'Ada', '--issuer', 'https://issuer.test',
    '--audience', 'flowdoc-test', '--signing-key-file', privateFile,
  ], {env: {}, stdout: (line) => { out = line; }});
  await expect(createJwtVerifier({
    audience: 'flowdoc-test', issuer: 'https://issuer.test', key,
  })(out)).resolves.toMatchObject({bucket: 'acme'});
});

it('emits service and admin claims with a TTL-bounded lifetime', async () => {
  const {privateFile} = keyPair();
  let out = '';
  await runTokenCli([
    '--bucket', 'acme', '--name', 'Service', '--service', '--admin', '--ttl', '2m',
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}, stdout: (line) => { out = line; }});
  const claims = decodeJwt(out);
  expect(claims).toMatchObject({service: true, admin: true, role: 'owner'});
  expect(Number(claims.exp) - Number(claims.iat)).toBe(120);
});

it('rejects admin with a non-owner role and malformed scope input', async () => {
  const {privateFile} = keyPair();
  await expect(runTokenCli([
    '--bucket', 'acme', '--name', 'Ada', '--service', '--admin', '--role', 'viewer',
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}})).rejects.toThrow('admin tokens must be owner tokens');
  await expect(runTokenCli([
    '--bucket', 'Bad Bucket!', '--name', 'Ada',
    '--issuer', 'https://issuer.test', '--signing-key-file', privateFile,
  ], {env: {}})).rejects.toThrow();
});

it('--verify accepts a default-audience token', async () => {
  const {privateFile, publicFile} = keyPair();
  let token = '';
  await runTokenCli([
    '--bucket', 'acme', '--name', 'Ada', '--issuer', 'https://issuer.test',
    '--signing-key-file', privateFile,
  ], {env: {}, stdout: (line) => { token = line; }});
  let verified = '';
  await runTokenCli([
    '--verify', token, '--issuer', 'https://issuer.test',
    '--public-key-file', publicFile,
  ], {env: {}, stdout: (line) => { verified = line; }});
  expect(JSON.parse(verified)).toMatchObject({bucket: 'acme', role: 'owner'});
});
