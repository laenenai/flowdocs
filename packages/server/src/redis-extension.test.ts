// Unit coverage for the Redis fan-out wiring. The extension factory is
// exercised against a stub ioredis client (the extension duplicates the
// passed client into its pub/sub pair), so no test opens a socket.
// buildRedisConfig is a pure function of the env slice it consumes, with
// TLS material read from temp files; the real extension behaviour against
// a live Redis is covered by the deployment proof in later tasks.

import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

import type {Redis as RedisClient} from 'ioredis';
import {afterAll, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';

import type {RedisExtensionConfig, RedisEnv} from './redis-extension.js';
import {
  buildRedisConfig,
  createRedisExtension,
  shouldRecordHistory,
} from './redis-extension.js';

/**
 * An ioredis stand-in covering exactly the surface the extension touches at
 * construction: `duplicate` for the pub/sub pair, `on` for the message
 * listener, and `subscribe` for the reply channel.
 */
function stubRedisClient(): RedisClient {
  const client = {
    status: 'wait',
    duplicate: vi.fn(() => stubRedisClient()),
    on: vi.fn(() => undefined),
    publish: vi.fn(() => Promise.resolve(1)),
    subscribe: vi.fn(
      (_channel: string, callback?: (error: Error | null) => void) => {
        callback?.(null);
      },
    ),
    quit: vi.fn(() => Promise.resolve()),
    disconnect: vi.fn(() => undefined),
  };
  return client as unknown as RedisClient;
}

const created: Array<{onDestroy(): Promise<void>}> = [];

/**
 * Builds the real extension against a stub client, so the configuration
 * assertions run offline. An explicit `redis` in the config wins, which is
 * how the Sentinel deployment path passes its client.
 */
function createRedisExtensionForTest(config: RedisExtensionConfig) {
  const extension = createRedisExtension({
    ...config,
    redis: config.redis ?? stubRedisClient(),
  });
  created.push(extension);
  return extension;
}

afterEach(async () => {
  for (const extension of created.splice(0)) {
    await extension.onDestroy();
  }
});

describe('createRedisExtension', () => {
  it('disables the redis Redlock and uses the instance identifier', () => {
    const extension = createRedisExtensionForTest({
      identifier: 'instance-1',
      awaitInitialSyncTimeout: 2000,
      host: 'redis',
      port: 6379,
    });
    expect((extension as any).configuration.identifier).toBe('instance-1');
    expect((extension as any).configuration.lockTimeout).toBe(0);
    expect((extension as any).configuration.awaitInitialSyncTimeout).toBe(2000);
  });

  it('passes a supplied client through for pub/sub duplication', () => {
    const redis = stubRedisClient();
    const extension = createRedisExtensionForTest({
      identifier: 'instance-1',
      awaitInitialSyncTimeout: 2000,
      redis,
    });
    expect((extension as any).configuration.redis).toBe(redis);
    expect(redis.duplicate).toHaveBeenCalledTimes(2);
  });

  it('keeps the configured host and port for the extension clients', () => {
    const extension = createRedisExtensionForTest({
      identifier: 'instance-1',
      awaitInitialSyncTimeout: 2000,
      host: 'redis',
      port: 6379,
    });
    expect((extension as any).configuration.host).toBe('redis');
    expect((extension as any).configuration.port).toBe(6379);
  });
});

describe('shouldRecordHistory', () => {
  it('does not record history for redis-origin updates', () => {
    expect(shouldRecordHistory({source: 'redis'})).toBe(false);
    expect(shouldRecordHistory({source: 'local'})).toBe(true);
    expect(shouldRecordHistory(undefined)).toBe(true);
  });

  it('keeps recording for connection origins and odd values', () => {
    expect(shouldRecordHistory({source: 'connection'})).toBe(true);
    expect(shouldRecordHistory(null)).toBe(true);
    expect(shouldRecordHistory('redis')).toBe(true);
    expect(shouldRecordHistory({source: 'import'})).toBe(true);
  });
});

const baseEnv: RedisEnv = {
  INSTANCE_ID: 'instance-1',
  REDIS_URL: 'redis://redis:6379',
  REDIS_SENTINELS: '',
  REDIS_NAME: '',
  REDIS_PASSWORD: '',
  REDIS_SENTINEL_PASSWORD: '',
  REDIS_PREFIX: 'hocuspocus',
  REDIS_AWAIT_INITIAL_SYNC_MS: 2000,
  REDIS_TLS_CA_FILE: '',
  REDIS_TLS_CERT_FILE: '',
  REDIS_TLS_KEY_FILE: '',
};

describe('buildRedisConfig', () => {
  it('maps the instance identity, sync wait, and prefix from env', () => {
    const config = buildRedisConfig({
      ...baseEnv,
      INSTANCE_ID: 'instance-2',
      REDIS_PREFIX: 'acme',
      REDIS_AWAIT_INITIAL_SYNC_MS: 500,
    });
    expect(config.identifier).toBe('instance-2');
    expect(config.awaitInitialSyncTimeout).toBe(500);
    expect(config.prefix).toBe('acme');
    expect(config.redis).toBeUndefined();
  });

  it('parses REDIS_URL into a host/port pair', () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_URL: 'redis://cache.internal:6380',
    });
    expect(config.host).toBe('cache.internal');
    expect(config.port).toBe(6380);
  });

  it('defaults the port when REDIS_URL omits it', () => {
    const config = buildRedisConfig({...baseEnv, REDIS_URL: 'redis://cache.internal'});
    expect(config.host).toBe('cache.internal');
    expect(config.port).toBe(6379);
  });

  it('carries credentials and the database from REDIS_URL', () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_URL: 'redis://app:secret@cache.internal:6379/2',
    });
    expect(config.options).toMatchObject({
      username: 'app',
      password: 'secret',
      db: 2,
    });
  });

  it('prefers REDIS_PASSWORD over the URL password for the direct client', () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_URL: 'redis://app:from-url@cache.internal:6379',
      REDIS_PASSWORD: 'from-env',
    });
    expect(config.options?.password).toBe('from-env');
    // An explicit REDIS_PASSWORD means bare-password AUTH (the shipped
    // ACL keeps the application grants on the default user and defines
    // no named user), so any username from the URL must NOT be sent —
    // AUTH app from-env would target a user that does not exist.
    expect(config.options?.username).toBeUndefined();
  });

  it('keeps the URL credentials when REDIS_PASSWORD is empty', () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_URL: 'redis://app:from-url@cache.internal:6379',
    });
    expect(config.options?.password).toBe('from-url');
  });

  it('rejects a REDIS_URL with an unsupported scheme', () => {
    expect(() =>
      buildRedisConfig({...baseEnv, REDIS_URL: 'postgres://db:5432'}),
    ).toThrow('REDIS_URL');
  });

  it('builds a sentinel client from REDIS_SENTINELS and REDIS_NAME', async () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_SENTINELS: 'sentinel-1:26379,sentinel-2',
      REDIS_NAME: 'mymaster',
    });
    expect(config.redis).toBeDefined();
    expect(config.host).toBeUndefined();
    expect(config.port).toBeUndefined();
    const options = config.redis!.options;
    expect(options.sentinels).toEqual([
      {host: 'sentinel-1', port: 26379},
      {host: 'sentinel-2', port: 26379},
    ]);
    expect(options.name).toBe('mymaster');
    // Building the configuration must never open sockets: the client
    // connects lazily, when the extension issues its first command.
    expect(options.lazyConnect).toBe(true);
    await config.redis!.disconnect();
  });

  it('authenticates sentinel data nodes and sentinels from the password env', async () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_SENTINELS: 'sentinel-1:26379',
      REDIS_NAME: 'mymaster',
      REDIS_PASSWORD: 'data-node-secret',
      REDIS_SENTINEL_PASSWORD: 'sentinel-secret',
    });
    const options = config.redis!.options;
    // The resolved primary/replica data nodes authenticate with the ACL
    // password; the Sentinel processes themselves use the separate one.
    expect(options.password).toBe('data-node-secret');
    expect(options.sentinelPassword).toBe('sentinel-secret');
    await config.redis!.disconnect();
  });

  it('sends no auth to sentinels or data nodes when the password env is empty', async () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_SENTINELS: 'sentinel-1:26379',
      REDIS_NAME: 'mymaster',
    });
    const options = config.redis!.options;
    // ioredis only authenticates when a non-empty password is configured;
    // with the env unset both stay nullish, so no AUTH is sent.
    expect(options.password).toBeFalsy();
    expect(options.sentinelPassword).toBeFalsy();
    await config.redis!.disconnect();
  });

  it('prefers the sentinel list over REDIS_URL', async () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_URL: 'redis://ignored.internal:6379',
      REDIS_SENTINELS: 'sentinel-1:26379',
      REDIS_NAME: 'mymaster',
    });
    expect(config.redis).toBeDefined();
    expect(config.host).toBeUndefined();
    await config.redis!.disconnect();
  });

  it('rejects a sentinel list with an empty host', () => {
    expect(() =>
      buildRedisConfig({
        ...baseEnv,
        REDIS_SENTINELS: 'sentinel-1:26379,:26380',
        REDIS_NAME: 'mymaster',
      }),
    ).toThrow('REDIS_SENTINELS');
  });

  it('rejects a sentinel list without a master name', () => {
    expect(() =>
      buildRedisConfig({
        ...baseEnv,
        REDIS_SENTINELS: 'sentinel-1:26379',
        REDIS_NAME: '',
      }),
    ).toThrow('REDIS_NAME');
  });

  it('rejects a sentinel entry with a non-numeric port', () => {
    expect(() =>
      buildRedisConfig({
        ...baseEnv,
        REDIS_SENTINELS: 'sentinel-1:http',
        REDIS_NAME: 'mymaster',
      }),
    ).toThrow('REDIS_SENTINELS');
  });
});

describe('buildRedisConfig TLS', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-redis-test-'));
  });

  afterAll(async () => {
    await rm(tempDir, {recursive: true, force: true});
  });

  async function writePem(name: string): Promise<string> {
    const file = path.join(tempDir, name);
    await writeFile(file, `-----BEGIN TEST MATERIAL-----\n${name}\n-----END TEST MATERIAL-----\n`);
    return file;
  }

  it('loads TLS material from the REDIS_TLS_* files', async () => {
    const [caFile, certFile, keyFile] = await Promise.all([
      writePem('ca.pem'),
      writePem('cert.pem'),
      writePem('key.pem'),
    ]);
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_TLS_CA_FILE: caFile,
      REDIS_TLS_CERT_FILE: certFile,
      REDIS_TLS_KEY_FILE: keyFile,
    });
    const tls = config.options?.tls as {ca?: Buffer; cert?: Buffer; key?: Buffer};
    expect(tls.ca?.toString()).toContain('ca.pem');
    expect(tls.cert?.toString()).toContain('cert.pem');
    expect(tls.key?.toString()).toContain('key.pem');
  });

  it('fails closed when a TLS file cannot be read', () => {
    expect(() =>
      buildRedisConfig({
        ...baseEnv,
        REDIS_TLS_CA_FILE: path.join(tempDir, 'missing.pem'),
      }),
    ).toThrow('REDIS_TLS_CA_FILE');
  });

  it('enables default TLS for rediss:// without explicit files', () => {
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_URL: 'rediss://cache.internal:6379',
    });
    expect(config.options?.tls).toBeDefined();
  });

  it('keeps a plain redis:// URL without TLS material unencrypted', () => {
    const config = buildRedisConfig({...baseEnv});
    expect(config.options?.tls).toBeUndefined();
  });

  it('applies TLS to sentinel-resolved connections', async () => {
    const caFile = await writePem('sentinel-ca.pem');
    const config = buildRedisConfig({
      ...baseEnv,
      REDIS_SENTINELS: 'sentinel-1:26379',
      REDIS_NAME: 'mymaster',
      REDIS_TLS_CA_FILE: caFile,
    });
    const options = config.redis!.options;
    expect(options.enableTLSForSentinelMode).toBe(true);
    expect((options.tls as {ca?: Buffer}).ca?.toString()).toContain('sentinel-ca.pem');
    await config.redis!.disconnect();
  });
});
