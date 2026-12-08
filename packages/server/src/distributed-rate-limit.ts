import {createHmac} from 'node:crypto';
import {Redis} from 'ioredis';

export type SharedRateLimiter = {
  take(input: {bucket: string; principal: string; documentId?: string; limit: number}): Promise<boolean>;
};

const SAFE_BUCKET = new Set(['write', 'comment', 'search', 'replace-all', 'mint']);

export function createSharedRateLimiter(deps: {
  increment(keyHmac: string, ttlSeconds: number): Promise<number>;
  hmac(value: string): string;
}): SharedRateLimiter {
  return {
    async take({bucket, principal, documentId, limit}) {
      if (!SAFE_BUCKET.has(bucket) || typeof principal !== 'string' || principal.length === 0 || principal.length > 256 ||
        (documentId !== undefined && (documentId.length === 0 || documentId.length > 256)) ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) return false;
      const window = Math.floor(Date.now() / 60_000);
      const key = deps.hmac(`v1\0${bucket}\0${principal}\0${documentId ?? ''}\0${window}`);
      return (await deps.increment(key, 70)) <= limit;
    },
  };
}

let redis: Redis | undefined;
let limiter: SharedRateLimiter | undefined;
const local = new Map<string, {count: number; expires: number}>();

function hmacKey(): Buffer {
  const configured = process.env.TREE_PRIVACY_HMAC_KEY?.trim();
  if (configured !== undefined && configured !== '') {
    const key = Buffer.from(configured, 'base64url');
    if (key.length === 32) return key;
  }
  const dev = process.env.ENCRYPTION_DEV_KEY?.trim();
  if (dev !== undefined && dev !== '') {
    const key = Buffer.from(dev, 'base64');
    if (key.length === 32) return key;
  }
  if (process.env.NODE_ENV === 'production') throw new Error('TREE_PRIVACY_HMAC_KEY is not configured');
  // Matches the explicitly development-only local fixture convention. Production never reaches this branch.
  return Buffer.from('Zmxvd2RvYy10cmVlLXByaXZhY3ktZGV2LWtleS0zMiE', 'base64url');
}

function localIncrement(key: string, ttl: number): number {
  if (local.size > 10_000) {
    const now = Date.now();
    for (const [candidate, row] of local) if (row.expires <= now) local.delete(candidate);
    if (local.size > 10_000) local.clear();
  }
  const now = Date.now();
  const previous = local.get(key);
  const row = previous !== undefined && previous.expires > now ? previous : {count: 0, expires: now + ttl * 1000};
  row.count += 1;
  local.set(key, row);
  return row.count;
}

/** Production uses expiring Redis HMAC keys; a Redis outage fails closed. */
export function sharedRateLimiter(): SharedRateLimiter {
  if (limiter !== undefined) return limiter;
  const increment = async (keyHmac: string, ttlSeconds: number): Promise<number> => {
    if (process.env.TREE_RATE_LIMIT_REDIS_DISABLED === 'true') {
      if (process.env.NODE_ENV === 'production') throw new Error('TREE_RATE_LIMIT_REDIS_DISABLED is development-only');
      return localIncrement(keyHmac, ttlSeconds);
    }
    try {
      if (redis === undefined) {
        redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
          lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false,
        });
        await redis.connect();
      }
      if (redis.status !== 'ready') await redis.connect();
      return Number(await redis.eval(
        'local c=redis.call("INCR",KEYS[1]); if c==1 then redis.call("EXPIRE",KEYS[1],ARGV[1]); end; return c',
        1, `flowdoc:rate:v1:${keyHmac}`, ttlSeconds,
      ));
    } catch (error) {
      if (process.env.NODE_ENV === 'production') throw new Error('Shared rate limiter unavailable', {cause: error});
      return localIncrement(keyHmac, ttlSeconds);
    }
  };
  limiter = createSharedRateLimiter({
    increment,
    hmac: (value) => createHmac('sha256', hmacKey()).update(value).digest('base64url'),
  });
  return limiter;
}
