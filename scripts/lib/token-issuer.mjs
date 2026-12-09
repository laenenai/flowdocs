import {createPublicKey, createPrivateKey, generateKeyPairSync} from 'node:crypto';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverRequire = createRequire(path.join(ROOT, 'packages/server/package.json'));
const {SignJWT} = serverRequire('jose');
const dotenv = serverRequire('dotenv');

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 900;
const DEFAULT_ISSUER = 'http://localhost:8088';
const DEFAULT_AUDIENCE = 'lexical-collab';
const DOCUMENT_ROLES = new Set(['viewer', 'commenter', 'editor', 'reviewer', 'owner']);

function assertTtl(ttlSeconds) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new Error('Token TTL must be between 1 and 900 seconds');
  }
  if (ttlSeconds > MAX_TTL_SECONDS) {
    throw new Error(`Token TTL must not exceed ${MAX_TTL_SECONDS} seconds`);
  }
}

function buildClaims(input, defaults) {
  const ttlSeconds = input.ttlSeconds ?? defaults.ttlSeconds;
  assertTtl(ttlSeconds);

  const role = input.role ?? 'owner';
  if (!DOCUMENT_ROLES.has(role)) {
    throw new Error(`Invalid document role: ${role}`);
  }

  if (input.admin === true && input.service !== true) {
    throw new Error('admin requires service');
  }
  if (input.admin === true && role !== 'owner') {
    throw new Error('admin tokens must be owner tokens');
  }

  const actor = input.actor ?? {id: 'cli', name: 'CLI'};
  const bucket = input.bucket ?? 'default';
  const prefix = input.prefix ?? '';
  const now = Math.floor(Date.now() / 1000);

  return {
    iss: defaults.issuer,
    aud: defaults.audience,
    sub: actor.id,
    name: actor.name,
    bucket,
    prefix,
    role,
    iat: now,
    nbf: now,
    exp: now + ttlSeconds,
    ...(input.documentId === undefined ? {} : {doc: input.documentId}),
    ...(actor.color === undefined ? {} : {color: actor.color}),
    ...(input.templateRoles === undefined ? {} : {templateRoles: input.templateRoles}),
    ...(input.treeGrants === undefined ? {} : {treeGrants: input.treeGrants}),
    ...(input.nodeRoles === undefined ? {} : {nodeRoles: input.nodeRoles}),
    ...(input.service === true ? {service: true} : {}),
    ...(input.admin === true ? {admin: true} : {}),
  };
}

/**
 * Per-run Ed25519 issuer for scripts and CI. Writes the public/private PEMs to
 * a temp directory so a containerized server can mount the public key. Never
 * logs a token.
 */
export async function createTokenIssuer(options = {}) {
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  assertTtl(ttlSeconds);

  const issuer = options.issuer ?? DEFAULT_ISSUER;
  const audience = options.audience ?? DEFAULT_AUDIENCE;

  let dir = options.dir;
  let ownsDir = false;
  if (dir === undefined) {
    dir = mkdtempSync(path.join(tmpdir(), 'flowdoc-token-issuer-'));
    ownsDir = true;
  } else {
    mkdirSync(dir, {recursive: true});
  }

  let privateKey;
  let privateKeyFile;
  if (options.privateKeyFile === undefined) {
    const pair = generateKeyPairSync('ed25519');
    privateKey = pair.privateKey;
    privateKeyFile = path.join(dir, 'private.pem');
    writeFileSync(privateKeyFile, pair.privateKey.export({type: 'pkcs8', format: 'pem'}), {
      mode: 0o600,
    });
  } else {
    privateKeyFile = path.resolve(options.privateKeyFile);
    privateKey = createPrivateKey(readFileSync(privateKeyFile));
  }
  chmodSync(privateKeyFile, 0o600);

  const publicKeyFile = path.join(dir, 'public.pem');
  const publicKey = createPublicKey(privateKey);
  writeFileSync(publicKeyFile, publicKey.export({type: 'spki', format: 'pem'}));

  const defaults = {issuer, audience, ttlSeconds};

  return {
    issuer,
    audience,
    publicKeyFile,
    privateKeyFile,
    async mint(input = {}) {
      return new SignJWT(buildClaims(input, defaults))
        .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
        .sign(privateKey);
    },
    env(extra = {}) {
      return {
        AUTH_ISSUER: issuer,
        AUTH_AUDIENCE: audience,
        AUTH_PUBLIC_KEY_FILE: publicKeyFile,
        ...extra,
      };
    },
    cleanup() {
      if (ownsDir) {
        rmSync(dir, {recursive: true, force: true});
      }
    },
  };
}

/** Alias for CI that keeps the generated keypair under `tmpdir()`. */
export async function createCiIssuer(options = {}) {
  return createTokenIssuer(options);
}

function loadEnvironmentFiles() {
  const merged = {};
  for (const file of ['.env', '.env.app']) {
    try {
      const parsed = dotenv.parse(readFileSync(path.join(ROOT, file)));
      for (const [key, value] of Object.entries(parsed)) {
        if (merged[key] === undefined && process.env[key] === undefined) {
          merged[key] = value;
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }
  return {...merged, ...process.env};
}

/** Mints a token from the repo's local environment and signing key. */
export async function mintFromEnvironment(input = {}) {
  const env = loadEnvironmentFiles();
  const signingKeyFile = env.FLOWDOC_TOKEN_SIGNING_KEY_FILE ||
    env.BFF_SIGNING_KEY_FILE ||
    path.join(ROOT, '.data/flowdoc-app-signing-key.pem');
  const issuer = input.issuer ?? env.AUTH_ISSUER ?? DEFAULT_ISSUER;
  const audience = input.audience ?? env.AUTH_AUDIENCE ?? DEFAULT_AUDIENCE;

  const created = await createTokenIssuer({
    audience,
    issuer,
    privateKeyFile: signingKeyFile,
  });
  try {
    return await created.mint(input);
  } finally {
    created.cleanup();
  }
}
