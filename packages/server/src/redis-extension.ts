import {readFileSync} from 'node:fs';

import {Redis} from '@hocuspocus/extension-redis';
import {Redis as RedisClient, type RedisOptions} from 'ioredis';

/**
 * The configuration `createRedisExtension` accepts. It mirrors the subset of
 * the extension's own configuration this app controls: the unique instance
 * identifier, the peer-state wait, and either a pre-built client (Sentinel
 * deployments) or a host/port pair the extension turns into its pub/sub pair.
 */
export type RedisExtensionConfig = {
  identifier: string;
  awaitInitialSyncTimeout: number;
  redis?: RedisClient;
  host?: string;
  port?: number;
  options?: RedisOptions;
};

/**
 * The env slice `buildRedisConfig` derives the extension configuration from.
 * Structurally satisfied by the full `env` object, and by plain objects in
 * tests, which keeps the translation a pure function.
 */
export type RedisEnv = {
  INSTANCE_ID: string;
  REDIS_URL: string;
  REDIS_SENTINELS: string;
  REDIS_NAME: string;
  REDIS_PASSWORD: string;
  REDIS_SENTINEL_PASSWORD: string;
  REDIS_PREFIX: string;
  REDIS_AWAIT_INITIAL_SYNC_MS: number;
  REDIS_TLS_CA_FILE: string;
  REDIS_TLS_CERT_FILE: string;
  REDIS_TLS_KEY_FILE: string;
};

/**
 * Redis replayed a remote instance's update onto this instance's document.
 * The originating instance records the history entry, so recording it again
 * here would duplicate the version row.
 */
export function shouldRecordHistory(origin: unknown): boolean {
  return !(
    typeof origin === 'object' &&
    origin !== null &&
    (origin as {source?: unknown}).source === 'redis'
  );
}

function readTlsFile(name: string, file: string): Buffer {
  try {
    return readFileSync(file);
  } catch (error) {
    throw new Error(
      `${name} (${file}) could not be read: ${(error as Error).message}`,
    );
  }
}

/**
 * TLS material for the Redis connection, from the optional
 * `REDIS_TLS_*` file paths. Any given file fails closed: a deployment that
 * asks for TLS must not silently fall back to plaintext.
 */
function readTlsOptions(
  env: RedisEnv,
): {tls?: NonNullable<RedisOptions['tls']>} {
  const {REDIS_TLS_CA_FILE, REDIS_TLS_CERT_FILE, REDIS_TLS_KEY_FILE} = env;
  if (
    REDIS_TLS_CA_FILE === '' &&
    REDIS_TLS_CERT_FILE === '' &&
    REDIS_TLS_KEY_FILE === ''
  ) {
    return {};
  }
  const tls: NonNullable<RedisOptions['tls']> = {};
  if (REDIS_TLS_CA_FILE !== '') {
    tls.ca = readTlsFile('REDIS_TLS_CA_FILE', REDIS_TLS_CA_FILE);
  }
  if (REDIS_TLS_CERT_FILE !== '') {
    tls.cert = readTlsFile('REDIS_TLS_CERT_FILE', REDIS_TLS_CERT_FILE);
  }
  if (REDIS_TLS_KEY_FILE !== '') {
    tls.key = readTlsFile('REDIS_TLS_KEY_FILE', REDIS_TLS_KEY_FILE);
  }
  return {tls};
}

/**
 * Parses a comma-separated `host:port` sentinel list. A bare host defaults
 * to the canonical sentinel port 26379.
 */
function parseSentinels(
  raw: string,
): Array<{host: string; port: number}> {
  return raw.split(',').map((entry) => {
    const trimmed = entry.trim();
    const [host, port] = trimmed.split(':');
    if (host === undefined || host === '') {
      throw new Error(
        `REDIS_SENTINELS entry "${trimmed}" must be host or host:port`,
      );
    }
    const resolvedPort =
      port === undefined || port === '' ? 26379 : Number(port);
    if (!Number.isInteger(resolvedPort) || resolvedPort <= 0) {
      throw new Error(
        `REDIS_SENTINELS entry "${trimmed}" has an invalid port`,
      );
    }
    return {host, port: resolvedPort};
  });
}

function parseRedisUrl(
  raw: string,
  tls: NonNullable<RedisOptions['tls']> | undefined,
): {host: string; port: number; options: RedisOptions} {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`REDIS_URL must be a valid URL (got "${raw}")`);
  }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    throw new Error('REDIS_URL must use redis:// or rediss://');
  }
  const options: RedisOptions = {};
  if (url.username !== '') {
    options.username = decodeURIComponent(url.username);
  }
  if (url.password !== '') {
    options.password = decodeURIComponent(url.password);
  }
  const db = url.pathname.replace(/^\//, '');
  if (db !== '') {
    const index = Number(db);
    if (!Number.isInteger(index) || index < 0) {
      throw new Error(`REDIS_URL database path must be a db index (got "/${db}")`);
    }
    options.db = index;
  }
  // Explicit files win; a rediss:// URL alone enables TLS with system CAs.
  options.tls = tls ?? (url.protocol === 'rediss:' ? {} : undefined);
  return {
    host: url.hostname,
    port: url.port === '' ? 6379 : Number(url.port),
    options,
  };
}

/**
 * Translates the Redis env slice into the extension configuration: the
 * instance identifier, the peer-state wait, the key prefix, and either a
 * Sentinel client (passed as `redis`) or the host/port pair of `REDIS_URL`.
 * A Sentinel list takes precedence over `REDIS_URL`. Pure given the env
 * values and the TLS files they name — building it never opens a socket.
 *
 * Credentials: `REDIS_PASSWORD` authenticates the data nodes in both
 * connection modes and takes precedence over a password embedded in
 * `REDIS_URL` (OpenBao rotates it, so the env is the source of truth).
 * With it set, the client authenticates with a bare password (AUTH
 * <password> — the shipped ACL keeps the application grants on the
 * `default` user and defines no named one), so a username embedded in
 * `REDIS_URL` is dropped: AUTH <url-user> <env-password> would target a
 * user that does not exist. `REDIS_SENTINEL_PASSWORD` authenticates the
 * Sentinel processes themselves when the cluster requires it. Both are
 * optional: when empty, direct connections keep any `REDIS_URL`
 * credentials untouched and Sentinel connections send no auth.
 */
export function buildRedisConfig(
  env: RedisEnv,
): RedisExtensionConfig & {prefix: string} {
  const {tls} = readTlsOptions(env);
  const base = {
    identifier: env.INSTANCE_ID,
    awaitInitialSyncTimeout: env.REDIS_AWAIT_INITIAL_SYNC_MS,
    prefix: env.REDIS_PREFIX,
  };

  if (env.REDIS_SENTINELS !== '') {
    if (env.REDIS_NAME === '') {
      throw new Error('REDIS_NAME is required when REDIS_SENTINELS is set');
    }
    const options: RedisOptions = {
      sentinels: parseSentinels(env.REDIS_SENTINELS),
      name: env.REDIS_NAME,
      // The extension duplicates this client for its pub/sub pair, so the
      // connection must start on the first command, not at construction.
      lazyConnect: true,
    };
    if (env.REDIS_PASSWORD !== '') {
      options.password = env.REDIS_PASSWORD;
    }
    if (env.REDIS_SENTINEL_PASSWORD !== '') {
      options.sentinelPassword = env.REDIS_SENTINEL_PASSWORD;
    }
    if (tls) {
      options.tls = tls;
      // ioredis only applies `tls` to sentinel-resolved hosts with this.
      options.enableTLSForSentinelMode = true;
    }
    return {...base, redis: new RedisClient(options)};
  }

  const {host, port, options} = parseRedisUrl(env.REDIS_URL, tls);
  // Explicit env credentials win over any embedded in the URL, and the
  // username goes with it: a bare-password AUTH resolves against the ACL
  // user the deployment actually defines (the shipped file: `default`).
  if (env.REDIS_PASSWORD !== '') {
    options.password = env.REDIS_PASSWORD;
    delete options.username;
  }
  return {...base, host, port, options};
}

/**
 * Creates the Hocuspocus Redis extension that fans document updates out to
 * every instance. Two settings are non-negotiable:
 *
 * - `identifier` is the unique instance id, so an instance never mistakes a
 *   peer's publish for its own;
 * - `lockTimeout: 0` disables the extension's Redis Redlock. Postgres is
 *   the correctness authority: a Redis-side lock must never make
 *   `onStoreDocument` skip the Postgres store during a failover.
 *
 * The env-derived key prefix rides along from `buildRedisConfig` (it is not
 * part of the fixed `RedisExtensionConfig` contract); without it the
 * extension's own `hocuspocus` default applies.
 */
export function createRedisExtension(config: RedisExtensionConfig): Redis {
  const {prefix, ...rest} = config as RedisExtensionConfig & {
    prefix?: string;
  };
  return new Redis({
    ...rest,
    lockTimeout: 0,
    prefix: prefix ?? 'hocuspocus',
  });
}
