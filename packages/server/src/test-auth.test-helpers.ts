import {generateKeyPairSync} from 'node:crypto';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {importPKCS8} from 'jose';

import {signAccessToken} from './auth-sign.js';
import type {DocumentRole} from './auth-types.js';

const TEST_ISSUER = 'https://issuer.test.flowdoc.invalid';
const TEST_AUDIENCE = 'flowdoc-test';
const DEFAULT_TTL_SECONDS = 300;

type TestAuthState = {
  dir: string;
  publicKeyFile: string;
  privateKeyFile: string;
  publicKeyPem: string;
  issuer: string;
  audience: string;
};

type TestAuthOptions = {
  /**
   * Defaults to `true`, which blanks the ambient dev settings. A pre-Stage-3
   * run can pass `false` to keep the ambient `AUTH_MODE` while still using a
   * real key and issuer.
   */
  jwtOnly?: boolean;
};

let state: TestAuthState | undefined;
let privateKeyPromise: Promise<CryptoKey> | undefined;

function ensureState(): TestAuthState {
  if (state !== undefined) {
    return state;
  }

  const dir = mkdtempSync(path.join(tmpdir(), `flowdoc-test-auth-${process.pid}-`));
  const {publicKey, privateKey} = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({type: 'spki', format: 'pem'}).toString();
  const publicKeyFile = path.join(dir, 'public.pem');
  const privateKeyFile = path.join(dir, 'private.pem');
  writeFileSync(publicKeyFile, publicKeyPem);
  writeFileSync(privateKeyFile, privateKey.export({type: 'pkcs8', format: 'pem'}), {
    mode: 0o600,
  });

  state = {
    dir,
    publicKeyFile,
    privateKeyFile,
    publicKeyPem,
    issuer: TEST_ISSUER,
    audience: TEST_AUDIENCE,
  };
  process.on('exit', () => {
    rmSync(dir, {force: true, recursive: true});
  });
  return state;
}

function getPrivateKey(current: TestAuthState): Promise<CryptoKey> {
  privateKeyPromise ??= importPKCS8(
    readFileSync(current.privateKeyFile, 'utf8'),
    'Ed25519',
  );
  return privateKeyPromise;
}

/**
 * Installs a deterministic JWT issuer environment before `env.ts` loads.
 * Idempotent within a worker: the keypair and temp directory are cached.
 */
export function installTestAuthEnvironment(options: TestAuthOptions = {}): void {
  const {jwtOnly = true} = options;
  const current = ensureState();

  if (jwtOnly) {
    process.env.AUTH_MODE = '';
    process.env.ALLOW_UNSAFE_PUBLIC_DEV_AUTH = '';
    process.env.AUTH_SERVICE_TOKEN = '';
    process.env.AUTH_JWKS_URL = '';
  }

  process.env.AUTH_ISSUER = current.issuer;
  process.env.AUTH_AUDIENCE = current.audience;
  process.env.AUTH_PUBLIC_KEY_FILE = current.publicKeyFile;
  process.env.TEST_AUTH_PRIVATE_KEY_FILE = current.privateKeyFile;
  process.env.TEST_AUTH_ISSUER = current.issuer;
  process.env.TEST_AUTH_AUDIENCE = current.audience;
}

/** The auth environment a child process needs to verify the parent's tokens. */
export function testAuthEnv(): NodeJS.ProcessEnv {
  const current = ensureState();
  return {
    AUTH_MODE: process.env.AUTH_MODE ?? '',
    AUTH_ISSUER: current.issuer,
    AUTH_AUDIENCE: current.audience,
    AUTH_PUBLIC_KEY_FILE: current.publicKeyFile,
    TEST_AUTH_PRIVATE_KEY_FILE: current.privateKeyFile,
    TEST_AUTH_ISSUER: current.issuer,
    TEST_AUTH_AUDIENCE: current.audience,
  };
}

export function testPublicKeyPem(): string {
  return ensureState().publicKeyPem;
}

export type TestTokenInput = {
  actor?: {id: string; name: string; color?: string};
  bucket?: string;
  prefix?: string;
  role?: DocumentRole;
  documentId?: string;
  templateRoles?: unknown;
  treeGrants?: unknown;
  nodeRoles?: unknown;
  service?: boolean;
  admin?: boolean;
  expiresInSeconds?: number;
  issuer?: string;
  audience?: string;
};

export async function mintTestToken(input: TestTokenInput = {}): Promise<string> {
  const current = ensureState();
  const privateKey = await getPrivateKey(current);
  return signAccessToken({
    actor: input.actor ?? {id: 'test-user', name: 'Test User', color: '#64748b'},
    bucket: input.bucket ?? 'acme',
    prefix: input.prefix ?? '',
    role: input.role ?? 'owner',
    documentId: input.documentId,
    templateRoles: input.templateRoles,
    treeGrants: input.treeGrants,
    nodeRoles: input.nodeRoles,
    service: input.service,
    admin: input.admin,
    issuer: input.issuer ?? current.issuer,
    audience: input.audience ?? current.audience,
    ttlSeconds: input.expiresInSeconds ?? DEFAULT_TTL_SECONDS,
  }, privateKey);
}

export const ownerToken = (
  input: Omit<TestTokenInput, 'role'> = {},
): Promise<string> => mintTestToken({...input, role: 'owner'});

export const viewerToken = (
  input: Omit<TestTokenInput, 'role'> = {},
): Promise<string> => mintTestToken({...input, role: 'viewer'});

export const scopedToken = (
  bucket: string,
  prefix: string,
  role: DocumentRole,
): Promise<string> => mintTestToken({bucket, prefix, role});

export const serviceToken = (
  input: Omit<TestTokenInput, 'service'> = {},
): Promise<string> => mintTestToken({...input, service: true});

export const adminToken = (
  input: Omit<TestTokenInput, 'service' | 'admin'> = {},
): Promise<string> => mintTestToken({...input, service: true, admin: true});
