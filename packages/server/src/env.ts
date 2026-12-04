import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {config as loadEnv} from 'dotenv';

// Workspace scripts run with cwd=packages/server, while the repository's
// documented config file lives at the repo root. Load a package-local .env
// first (if present), then fall back to the root .env.
loadEnv({quiet: true});
const packageDir = path.dirname(fileURLToPath(import.meta.url));
loadEnv({path: path.resolve(packageDir, '../../../.env'), quiet: true});

function readInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function readBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = raw.trim().toLowerCase();
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  throw new Error(`${name} must be "true" or "false"`);
}

function readAuthMode(): 'dev' | 'jwt' {
  const raw = process.env.AUTH_MODE?.trim();
  // Fail closed: JWT is the only implicit mode. Dev must be explicitly opted
  // into with AUTH_MODE=dev (and is forbidden in production below).
  const mode = raw || 'jwt';
  if (mode !== 'dev' && mode !== 'jwt') {
    throw new Error('AUTH_MODE must be "dev" or "jwt"');
  }
  return mode;
}

function readEncryptionProvider(nodeEnv: string): 'local' | 'openbao' {
  const raw = process.env.ENCRYPTION_PROVIDER?.trim();
  // Production defaults to the managed key service. Local keys are a
  // development-only convenience and are never allowed in production.
  const provider = raw || (nodeEnv === 'production' ? 'openbao' : 'local');
  if (provider !== 'local' && provider !== 'openbao') {
    throw new Error('ENCRYPTION_PROVIDER must be "local" or "openbao"');
  }
  if (provider === 'local' && nodeEnv === 'production') {
    throw new Error(
      'ENCRYPTION_PROVIDER=local is not allowed when NODE_ENV=production; use ENCRYPTION_PROVIDER=openbao',
    );
  }
  return provider;
}

const NODE_ENV = process.env.NODE_ENV ?? 'development';
const AUTH_MODE = readAuthMode();

if (AUTH_MODE === 'dev' && NODE_ENV === 'production') {
  throw new Error(
    'AUTH_MODE=dev is not allowed when NODE_ENV=production; use AUTH_MODE=jwt',
  );
}

const ENCRYPTION_PROVIDER = readEncryptionProvider(NODE_ENV);
const ENCRYPTION_ALLOW_LEGACY_PLAINTEXT = readBool(
  'ENCRYPTION_ALLOW_LEGACY_PLAINTEXT',
  false,
);
const OPENBAO_ALLOW_HTTP = readBool('OPENBAO_ALLOW_HTTP', false);

if (ENCRYPTION_ALLOW_LEGACY_PLAINTEXT && NODE_ENV === 'production') {
  throw new Error(
    'ENCRYPTION_ALLOW_LEGACY_PLAINTEXT is not allowed when NODE_ENV=production; run npm run migrate:encryption',
  );
}
if (OPENBAO_ALLOW_HTTP && NODE_ENV === 'production') {
  throw new Error(
    'OPENBAO_ALLOW_HTTP is not allowed when NODE_ENV=production; OpenBao must use https://',
  );
}

const AUTH_JWKS_URL = process.env.AUTH_JWKS_URL?.trim() ?? '';
const AUTH_PUBLIC_KEY_FILE = process.env.AUTH_PUBLIC_KEY_FILE?.trim() ?? '';
const AUTH_SERVICE_TOKEN = process.env.AUTH_SERVICE_TOKEN?.trim() ?? '';
const AUTH_DISABLE_COLLECTION_ROUTES =
  process.env.AUTH_DISABLE_COLLECTION_ROUTES?.trim() === 'true';

if (AUTH_MODE === 'jwt') {
  if (!process.env.AUTH_ISSUER?.trim()) {
    throw new Error('AUTH_ISSUER is required when AUTH_MODE=jwt');
  }
  if (!AUTH_JWKS_URL && !AUTH_PUBLIC_KEY_FILE) {
    throw new Error(
      'AUTH_JWKS_URL or AUTH_PUBLIC_KEY_FILE is required when AUTH_MODE=jwt',
    );
  }
  if (!AUTH_SERVICE_TOKEN && !AUTH_DISABLE_COLLECTION_ROUTES) {
    throw new Error(
      'AUTH_SERVICE_TOKEN is required when AUTH_MODE=jwt; set AUTH_DISABLE_COLLECTION_ROUTES=true to expose document routes without collection create/list',
    );
  }
}

export const env = {
  NODE_ENV,
  DATABASE_URL:
    process.env.DATABASE_URL ??
    'postgres://lexical:lexical@localhost:5434/lexical',
  API_PORT: readInt('API_PORT', 3000),
  COLLAB_PORT: readInt('COLLAB_PORT', 1234),
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  TRANSLATION_PROVIDER: process.env.TRANSLATION_PROVIDER ?? '',
  TRANSLATION_API_URL: process.env.TRANSLATION_API_URL ?? '',
  TRANSLATION_API_KEY: process.env.TRANSLATION_API_KEY ?? '',
  TRANSLATION_TIMEOUT_MS: readInt('TRANSLATION_TIMEOUT_MS', 15000),
  AUTH_MODE,
  AUTH_ISSUER:
    process.env.AUTH_ISSUER?.trim() || 'http://localhost:3000',
  AUTH_AUDIENCE:
    process.env.AUTH_AUDIENCE?.trim() || 'lexical-collab',
  AUTH_JWKS_URL,
  AUTH_PUBLIC_KEY_FILE,
  AUTH_SERVICE_TOKEN,
  AUTH_DISABLE_COLLECTION_ROUTES,
  ENCRYPTION_PROVIDER,
  ENCRYPTION_DEV_KEY: process.env.ENCRYPTION_DEV_KEY?.trim() ?? '',
  ENCRYPTION_ALLOW_LEGACY_PLAINTEXT,
  OPENBAO_ADDR: process.env.OPENBAO_ADDR?.trim() ?? '',
  OPENBAO_TOKEN_FILE: process.env.OPENBAO_TOKEN_FILE?.trim() ?? '',
  OPENBAO_TOKEN: process.env.OPENBAO_TOKEN?.trim() ?? '',
  OPENBAO_ALLOW_HTTP,
  OPENBAO_TRANSIT_MOUNT:
    process.env.OPENBAO_TRANSIT_MOUNT?.trim() || 'transit',
  OPENBAO_DOCUMENT_KEY:
    process.env.OPENBAO_DOCUMENT_KEY?.trim() || 'lexical-documents',
  OPENBAO_TIMEOUT_MS: readInt('OPENBAO_TIMEOUT_MS', 5000),
  OPENBAO_CA_FILE: process.env.OPENBAO_CA_FILE?.trim() ?? '',
};
