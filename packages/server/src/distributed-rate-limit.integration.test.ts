import {createHmac, randomUUID} from 'node:crypto';
import {Redis} from 'ioredis';
import {afterAll, describe, expect, it} from 'vitest';

import {createSharedRateLimiter} from './distributed-rate-limit.js';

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

describe('shared fixed-window abuse limits', () => {
  afterAll(async () => {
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
