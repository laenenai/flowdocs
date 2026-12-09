import {createHmac, randomUUID} from 'node:crypto';
import {Redis} from 'ioredis';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {createSharedRateLimiter,sharedRateLimiter} from './distributed-rate-limit.js';

const secret = Buffer.alloc(32, 7);
const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {lazyConnect: true, maxRetriesPerRequest: 1});
const prefix = `task11:${randomUUID()}:`;

async function increment(keyHmac: string, ttlSeconds: number): Promise<number> {
  const count = await redis.eval(
    'local c=redis.call("INCR",KEYS[1]); if c==1 then redis.call("EXPIRE",KEYS[2],ARGV[1]); end; return c',
    2, `${prefix}${keyHmac}`, `${prefix}${keyHmac}`, ttlSeconds,
  ) as number;
  return Number(count);
}
const deps = {increment, hmac: (value: string) => createHmac('sha256', secret).update(value).digest('base64url')};

// Redis is the production transport and CI starts one. Keep the suite
// runnable without it by skipping only the shared-store cases; the
// production-bypass guard below never touches Redis.
const redisAvailable = await redis.connect().then(() => true).catch(() => false);

describe.skipIf(!redisAvailable)('shared fixed-window abuse limits', () => {
  beforeAll(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date('2026-01-01T00:00:30Z'));
  });

  afterAll(async () => {
    vi.useRealTimers();
    if (!redisAvailable) {
      redis.disconnect();
      return;
    }
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it.each([
    ['write', 60, 61], ['comment', 30, 31], ['search', 60, 61], ['replace-all', 5, 6], ['mint', 10, 11],
  ])('two independently configured instances share the %s limit', async (bucket, limit, over) => {
    const first = createSharedRateLimiter(deps);
    const second = createSharedRateLimiter(deps);
    const principal = `${bucket}-principal`;
    const documentId = bucket === 'mint' ? undefined : `${bucket}-document`;
    for (let i = 0; i < limit; i += 1) {
      const take = i % 2 === 0 ? first : second;
      expect(await take.take({bucket, principal, documentId, limit}), `${bucket} request ${i + 1}`).toBe(true);
    }
    expect(await first.take({bucket, principal, documentId, limit}), `${bucket} request ${over}`).toBe(false);
    if (documentId !== undefined) {
      expect(await second.take({bucket, principal, documentId: 'another-document', limit})).toBe(true);
      expect(await second.take({bucket, principal: 'another-principal', documentId, limit})).toBe(true);
    }
  });
});

describe('production rate-limit guard', () => {
  it('rejects the local Redis bypass in production',async () => {
    const previous = {node: process.env.NODE_ENV,disabled: process.env.TREE_RATE_LIMIT_REDIS_DISABLED,key: process.env.TREE_PRIVACY_HMAC_KEY};
    try {
      process.env.NODE_ENV = 'production';
      process.env.TREE_RATE_LIMIT_REDIS_DISABLED = 'true';
      process.env.TREE_PRIVACY_HMAC_KEY = Buffer.alloc(32,8).toString('base64url');
      await expect(sharedRateLimiter().take({bucket: 'search',principal: 'production-proof',documentId: randomUUID(),limit: 60}))
        .rejects.toThrow(/development-only/i);
    } finally {
      for (const [name,value] of [['NODE_ENV',previous.node],['TREE_RATE_LIMIT_REDIS_DISABLED',previous.disabled],['TREE_PRIVACY_HMAC_KEY',previous.key]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});
