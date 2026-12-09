import {hostname} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {config as loadEnv} from 'dotenv';

import {resolveRepoFile} from './config-paths.js';
import {readFlowdocLimits} from './flowdoc/limits.js';
import {readDefaultTreeTemplate} from './templates/default-tree.js';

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

function readBoundedInt(name: string, fallback: number, maximum: number): number {
  const value = readInt(name, fallback);
  if (value > maximum) throw new Error(`${name} must not exceed ${maximum}`);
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

function readStorageProvider(nodeEnv: string): 'local' | 's3' {
  const raw = process.env.STORAGE_PROVIDER?.trim();
  // Production defaults to private S3-compatible storage. The filesystem
  // provider is a development convenience and is refused in production.
  const provider = raw || (nodeEnv === 'production' ? 's3' : 'local');
  if (provider !== 'local' && provider !== 's3') {
    throw new Error('STORAGE_PROVIDER must be "local" or "s3"');
  }
  if (provider === 'local' && nodeEnv === 'production') {
    throw new Error(
      'STORAGE_PROVIDER=local is not allowed when NODE_ENV=production; use STORAGE_PROVIDER=s3',
    );
  }
  return provider;
}

const NODE_ENV = process.env.NODE_ENV ?? 'development';
const AUTH_MODE = readAuthMode();
const ALLOW_UNSAFE_PUBLIC_DEV_AUTH = readBool('ALLOW_UNSAFE_PUBLIC_DEV_AUTH', false);
if (ALLOW_UNSAFE_PUBLIC_DEV_AUTH && NODE_ENV === 'production') {
  throw new Error('ALLOW_UNSAFE_PUBLIC_DEV_AUTH is never allowed in production');
}
export function isLoopbackBindHost(value: string): boolean {
  const host = value.trim().toLowerCase();
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
}
const API_BIND_HOST = process.env.API_BIND_HOST?.trim() || (AUTH_MODE === 'dev' ? '127.0.0.1' : '0.0.0.0');
const COLLAB_BIND_HOST = process.env.COLLAB_BIND_HOST?.trim() || (AUTH_MODE === 'dev' ? '127.0.0.1' : '0.0.0.0');
if (AUTH_MODE === 'dev' && !ALLOW_UNSAFE_PUBLIC_DEV_AUTH &&
  (!isLoopbackBindHost(API_BIND_HOST) || !isLoopbackBindHost(COLLAB_BIND_HOST))) {
  throw new Error('Dev authentication is loopback-only; set ALLOW_UNSAFE_PUBLIC_DEV_AUTH=true only for an explicitly isolated development deployment');
}

// Dev and test convenience: apply pending migrations before listening.
// Production defaults to an explicit migration step and fails fast otherwise.
const AUTO_MIGRATE = readBool('AUTO_MIGRATE', NODE_ENV !== 'production');
const ALLOW_PENDING_MIGRATIONS = readBool(
  'ALLOW_PENDING_MIGRATIONS',
  false,
);
if (ALLOW_PENDING_MIGRATIONS && NODE_ENV === 'production') {
  throw new Error(
    'ALLOW_PENDING_MIGRATIONS is not allowed when NODE_ENV=production; run npm run db:migrate',
  );
}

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
const ANCHOR_EXPORT_REFS = readBool('ANCHOR_EXPORT_REFS', false);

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

const ASSET_BYTES_LIMIT = 15 * 1024 * 1024;
const ASSET_MAX_BYTES = readInt('ASSET_MAX_BYTES', 10 * 1024 * 1024);
if (ASSET_MAX_BYTES > ASSET_BYTES_LIMIT) {
  throw new Error('ASSET_MAX_BYTES must not exceed 15 MiB');
}

const STORAGE_PROVIDER = readStorageProvider(NODE_ENV);
const ASSET_LOCAL_DIR =
  process.env.ASSET_LOCAL_DIR?.trim() || '.data/assets';
const ASSET_MAX_PIXELS = readInt('ASSET_MAX_PIXELS', 40_000_000);
const S3_ENDPOINT = process.env.S3_ENDPOINT?.trim() ?? '';
const S3_REGION = process.env.S3_REGION?.trim() || 'us-east-1';
const S3_BUCKET = process.env.S3_BUCKET?.trim() ?? '';
const S3_ACCESS_KEY_ID = process.env.S3_ACCESS_KEY_ID?.trim() ?? '';
const S3_SECRET_ACCESS_KEY = process.env.S3_SECRET_ACCESS_KEY?.trim() ?? '';
const S3_FORCE_PATH_STYLE = readBool('S3_FORCE_PATH_STYLE', true);
const S3_AUTO_CREATE_BUCKET = readBool('S3_AUTO_CREATE_BUCKET', false);

if (STORAGE_PROVIDER === 's3') {
  if (S3_BUCKET === '') {
    throw new Error('S3_BUCKET is required when STORAGE_PROVIDER=s3');
  }
  if (S3_ACCESS_KEY_ID === '') {
    throw new Error('S3_ACCESS_KEY_ID is required when STORAGE_PROVIDER=s3');
  }
  if (S3_SECRET_ACCESS_KEY === '') {
    throw new Error(
      'S3_SECRET_ACCESS_KEY is required when STORAGE_PROVIDER=s3',
    );
  }
  if (S3_ENDPOINT !== '') {
    let endpoint: URL;
    try {
      endpoint = new URL(S3_ENDPOINT);
    } catch {
      throw new Error('S3_ENDPOINT must be a valid absolute URL');
    }
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
      throw new Error('S3_ENDPOINT must use http:// or https://');
    }
  }
}

const API_DOCS_ENABLED = readBool('API_DOCS_ENABLED', true);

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

const API_PORT = readInt('API_PORT', 3000);
const COLLAB_PORT = readInt('COLLAB_PORT', 1234);
// The collaboration listener's health endpoint lives on its own port so the
// ingress can probe WebSocket readiness without going through the API.
const WS_HEALTH_PORT = readInt('WS_HEALTH_PORT', COLLAB_PORT + 1);
// Identity defaults come from the deployment contract: the hostname when
// INSTANCE_ID is unset, and an empty DC label when INSTANCE_DC is unset.
const INSTANCE_ID = process.env.INSTANCE_ID?.trim() || hostname();
const INSTANCE_DC = process.env.INSTANCE_DC?.trim() ?? '';
// Graceful-shutdown envelope: readiness flips first, the ingress has
// DRAIN_DELAY_MS to remove the instance, and the hard stop is bounded by
// SHUTDOWN_TIMEOUT_MS (below the orchestrator's kill timeout).
const DRAIN_DELAY_MS = readInt('DRAIN_DELAY_MS', 30000);
const SHUTDOWN_TIMEOUT_MS = readInt('SHUTDOWN_TIMEOUT_MS', 80000);
// The drain window must leave the teardown time inside the watchdog-bounded
// envelope: a delay at or beyond the timeout means the watchdog fires the
// instant the delay ends, so the process is killed unflushed. Refuse the
// configuration at startup instead of failing at the first deploy.
if (DRAIN_DELAY_MS >= SHUTDOWN_TIMEOUT_MS) {
  throw new Error(
    'DRAIN_DELAY_MS must be lower than SHUTDOWN_TIMEOUT_MS — the drain ' +
      'window has to leave the teardown time inside the shutdown envelope',
  );
}

// Upper bound on connections per instance. Cross-instance advisory locks hold
// a client while they wait, so the pool must be sized against the database's
// max_connections divided by the expected instance count.
const DB_POOL_MAX = readInt('DB_POOL_MAX', 20);
const RUNTIME_DATABASE_URL = process.env.FLOWDOC_RUNTIME_DATABASE_URL?.trim() ?? '';
const RETENTION_DATABASE_URL = process.env.FLOWDOC_RETENTION_DATABASE_URL?.trim() ?? '';
if (NODE_ENV === 'development' && (RUNTIME_DATABASE_URL === '' || RETENTION_DATABASE_URL === '')) {
  console.warn('Database role separation is using the development administrator fallback; configure FLOWDOC_RUNTIME_DATABASE_URL and FLOWDOC_RETENTION_DATABASE_URL before deployment');
}

// Upper bound on simultaneous collaboration connections this instance will
// host. Once reached, Hocuspocus rejects further connections so a single
// instance cannot exhaust the fleet's memory or database pool.
const MAX_WS_CONNECTIONS = readInt('MAX_WS_CONNECTIONS', 2000);

// Redis is the cross-instance transport for live collaboration — never the
// source of truth. Postgres keeps that role, including write coordination.
const REDIS_URL = process.env.REDIS_URL?.trim() ?? '';
const REDIS_SENTINELS = process.env.REDIS_SENTINELS?.trim() ?? '';
const REDIS_NAME = process.env.REDIS_NAME?.trim() ?? '';
// ACL credentials, preferred over any password embedded in REDIS_URL
// because OpenBao rotates them. REDIS_PASSWORD authenticates the data
// nodes in both connection modes (direct and Sentinel) with a bare-
// password AUTH — the deployed ACL keeps the application grants on the
// `default` user — so a username embedded in REDIS_URL is dropped when
// it is set. REDIS_SENTINEL_PASSWORD authenticates the Sentinel
// processes themselves when they require it.
const REDIS_PASSWORD = process.env.REDIS_PASSWORD?.trim() ?? '';
const REDIS_SENTINEL_PASSWORD =
  process.env.REDIS_SENTINEL_PASSWORD?.trim() ?? '';
const REDIS_PREFIX = process.env.REDIS_PREFIX?.trim() || 'hocuspocus';
const REDIS_TLS_CA_FILE = process.env.REDIS_TLS_CA_FILE?.trim() ?? '';
const REDIS_TLS_CERT_FILE = process.env.REDIS_TLS_CERT_FILE?.trim() ?? '';
const REDIS_TLS_KEY_FILE = process.env.REDIS_TLS_KEY_FILE?.trim() ?? '';
// How long afterLoadDocument waits for a peer instance to send its state when
// the document is already open elsewhere. A lone load is never delayed.
const REDIS_AWAIT_INITIAL_SYNC_MS = readInt('REDIS_AWAIT_INITIAL_SYNC_MS', 2000);

if (REDIS_SENTINELS !== '' && REDIS_NAME === '') {
  throw new Error('REDIS_NAME is required when REDIS_SENTINELS is set');
}
if (NODE_ENV === 'production' && REDIS_URL === '' && REDIS_SENTINELS === '') {
  throw new Error(
    'REDIS_URL or REDIS_SENTINELS is required when NODE_ENV=production',
  );
}

// Exact identity of the default schema-1 tree template used for new trees.
// Unset (or blank) is exactly the built-in flowdoc/default-tree@1.0.0; a
// set-but-invalid value fails startup here — there is no secondary fallback
// and never a `latest` resolution. Readiness independently verifies the
// configured default resolves to a published deployment-scoped standalone
// schema-1 row with an intact canonical hash.
const DEFAULT_TREE_TEMPLATE = readDefaultTreeTemplate(
  process.env.FLOWDOC_DEFAULT_TREE_TEMPLATE,
);

// Local environments document `.data/openbao-token`, but npm workspace scripts
// run the server with cwd=packages/server while the app stack writes the token
// at the repo root. Resolve relative token paths against the repo root so every
// entry point reads the file `openbao-init-dev` wrote.
const OPENBAO_TOKEN_FILE_VALUE = process.env.OPENBAO_TOKEN_FILE?.trim() ?? '';
const OPENBAO_TOKEN_FILE =
  OPENBAO_TOKEN_FILE_VALUE === ''
    ? ''
    : resolveRepoFile(OPENBAO_TOKEN_FILE_VALUE);

export const env = {
  NODE_ENV,
  DATABASE_URL:
    process.env.DATABASE_URL ??
    'postgres://lexical:lexical@localhost:5434/lexical',
  API_PORT,
  COLLAB_PORT,
  API_BIND_HOST,
  COLLAB_BIND_HOST,
  ALLOW_UNSAFE_PUBLIC_DEV_AUTH,
  TREE_PRIVACY_HMAC_KEY: process.env.TREE_PRIVACY_HMAC_KEY?.trim() ?? '',
  TREE_RETENTION_PURGE_ENABLED: readBool('TREE_RETENTION_PURGE_ENABLED', false),
  TREE_RETENTION_SIGNOFF: process.env.TREE_RETENTION_SIGNOFF?.trim() ?? '',
  TREE_CONTENT_RETENTION_DAYS: readBoundedInt('TREE_CONTENT_RETENTION_DAYS', 90, 365),
  TREE_ACTIVITY_RETENTION_DAYS: readBoundedInt('TREE_ACTIVITY_RETENTION_DAYS', 365, 3650),
  TREE_LOG_RETENTION_DAYS: readBoundedInt('TREE_LOG_RETENTION_DAYS', 30, 90),
  TREE_METRICS_RETENTION_DAYS: readBoundedInt('TREE_METRICS_RETENTION_DAYS', 90, 365),
  TREE_BACKUP_RETENTION_DAYS: readBoundedInt('TREE_BACKUP_RETENTION_DAYS', 35, 90),
  TREE_SUPPORT_RETENTION_DAYS: readBoundedInt('TREE_SUPPORT_RETENTION_DAYS', 7, 30),
  WS_HEALTH_PORT,
  INSTANCE_ID,
  INSTANCE_DC,
  DRAIN_DELAY_MS,
  SHUTDOWN_TIMEOUT_MS,
  DB_POOL_MAX,
  FLOWDOC_RUNTIME_DATABASE_URL: RUNTIME_DATABASE_URL || process.env.DATABASE_URL || 'postgres://lexical:lexical@localhost:5434/lexical',
  FLOWDOC_RETENTION_DATABASE_URL: RETENTION_DATABASE_URL || process.env.DATABASE_URL || 'postgres://lexical:lexical@localhost:5434/lexical',
  FLOWDOC_DATABASE_ROLE_CONFIG_COMPLETE: RUNTIME_DATABASE_URL !== '' && RETENTION_DATABASE_URL !== '',
  MAX_WS_CONNECTIONS,
  REDIS_URL: REDIS_URL || 'redis://localhost:6379',
  REDIS_SENTINELS,
  REDIS_NAME,
  REDIS_PASSWORD,
  REDIS_SENTINEL_PASSWORD,
  REDIS_PREFIX,
  REDIS_AWAIT_INITIAL_SYNC_MS,
  REDIS_TLS_CA_FILE,
  REDIS_TLS_CERT_FILE,
  REDIS_TLS_KEY_FILE,
  CORS_ORIGIN: process.env.CORS_ORIGIN ?? 'http://localhost:5173',
  TRANSLATION_PROVIDER: process.env.TRANSLATION_PROVIDER ?? '',
  TRANSLATION_API_URL: process.env.TRANSLATION_API_URL ?? '',
  TRANSLATION_API_KEY: process.env.TRANSLATION_API_KEY ?? '',
  TRANSLATION_TIMEOUT_MS: readInt('TRANSLATION_TIMEOUT_MS', 15000),
  API_DOCS_ENABLED,
  AUTH_MODE,
  AUTH_ISSUER:
    process.env.AUTH_ISSUER?.trim() || 'http://localhost:3000',
  AUTH_AUDIENCE:
    process.env.AUTH_AUDIENCE?.trim() || 'lexical-collab',
  AUTH_JWKS_URL,
  AUTH_PUBLIC_KEY_FILE,
  AUTH_SERVICE_TOKEN,
  AUTH_DISABLE_COLLECTION_ROUTES,
  AUTO_MIGRATE,
  ALLOW_PENDING_MIGRATIONS,
  ANCHOR_EXPORT_REFS,
  ENCRYPTION_PROVIDER,
  ENCRYPTION_DEV_KEY: process.env.ENCRYPTION_DEV_KEY?.trim() ?? '',
  ENCRYPTION_ALLOW_LEGACY_PLAINTEXT,
  OPENBAO_ADDR: process.env.OPENBAO_ADDR?.trim() ?? '',
  OPENBAO_TOKEN_FILE,
  OPENBAO_TOKEN: process.env.OPENBAO_TOKEN?.trim() ?? '',
  OPENBAO_ALLOW_HTTP,
  OPENBAO_TRANSIT_MOUNT:
    process.env.OPENBAO_TRANSIT_MOUNT?.trim() || 'transit',
  OPENBAO_DOCUMENT_KEY:
    process.env.OPENBAO_DOCUMENT_KEY?.trim() || 'lexical-documents',
  OPENBAO_TIMEOUT_MS: readInt('OPENBAO_TIMEOUT_MS', 5000),
  OPENBAO_CA_FILE: process.env.OPENBAO_CA_FILE?.trim() ?? '',
  STORAGE_PROVIDER,
  ASSET_LOCAL_DIR,
  ASSET_MAX_BYTES,
  ASSET_MAX_PIXELS,
  S3_ENDPOINT,
  S3_REGION,
  S3_BUCKET,
  S3_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY,
  S3_FORCE_PATH_STYLE,
  S3_AUTO_CREATE_BUCKET,
  FLOWDOC_LIMITS: readFlowdocLimits(),
  defaultTreeTemplate: DEFAULT_TREE_TEMPLATE,
};
