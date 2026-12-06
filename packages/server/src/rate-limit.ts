/**
 * In-memory, per-instance rate limiting.
 *
 * A token bucket per key: every request consumes one token, the bucket
 * refills continuously, and a burst can never spend more than `capacity`.
 * This is deliberately a *secondary*, best-effort limiter for a single
 * instance — the ingress stays the primary distributed limiter (plan
 * Task 13); the buckets neither coordinate across instances nor survive a
 * restart, and that is all they need to do here.
 *
 * Auth failures are handled by the `penaltyStatuses`/`penaltyCount` options:
 * a response with one of those statuses drains extra tokens for the same
 * key, so a client hammering unauthenticated requests exhausts its budget
 * many times faster than a legitimate one.
 */

import type {Request, RequestHandler} from 'express';

/** The fixed Task 13 interface: an atomic consume-if-available check. */
export type TokenBucket = {
  take(key: string): boolean;
};

/**
 * Upper bound on tracked keys. The maps below are per-process state keyed
 * by client identity; without a cap a spoofed forwarded-for spray could
 * grow them without limit. Buckets that have refilled to capacity are
 * stateless — dropping them cannot change future behavior — so the sweep
 * is lossless.
 */
const MAX_TRACKED_KEYS = 10_000;

/**
 * Creates a token bucket keyed by an arbitrary string.
 *
 * `take` consumes one token if the bucket for `key` holds one, refilling
 * first from the elapsed time. Buckets start full. The optional `now`
 * (milliseconds) is the injectable clock tests use.
 */
export function createTokenBucket(input: {
  capacity: number;
  refillPerSecond: number;
  now?: () => number;
}): TokenBucket {
  const {capacity, refillPerSecond} = input;
  const now = input.now ?? (() => Date.now());
  if (!Number.isFinite(capacity) || capacity < 1) {
    throw new Error('capacity must be a number >= 1');
  }
  if (!Number.isFinite(refillPerSecond) || refillPerSecond <= 0) {
    throw new Error('refillPerSecond must be a positive number');
  }

  const tokens = new Map<string, number>();
  const updatedAt = new Map<string, number>();

  function sweep(at: number): void {
    for (const key of tokens.keys()) {
      const last = updatedAt.get(key) ?? at;
      const refilled =
        (tokens.get(key) ?? 0) + Math.max(0, (at - last) / 1000) * refillPerSecond;
      if (refilled >= capacity) {
        tokens.delete(key);
        updatedAt.delete(key);
      }
    }
  }

  return {
    take(key: string): boolean {
      const at = now();
      if (tokens.size > MAX_TRACKED_KEYS) {
        // Drop the lossless entries (full buckets) first. If even that
        // frees nothing — a genuine flood of distinct non-refilled keys —
        // reset wholesale so the maps stay bounded no matter what. A
        // reset only ever *grants* tokens, never takes them away.
        sweep(at);
        if (tokens.size > MAX_TRACKED_KEYS) {
          tokens.clear();
          updatedAt.clear();
        }
      }
      const last = updatedAt.get(key);
      // A first-seen key starts full; only elapsed time after that refills.
      const elapsed = last === undefined ? 0 : Math.max(0, (at - last) / 1000);
      const current = Math.min(
        capacity,
        (tokens.get(key) ?? capacity) + elapsed * refillPerSecond,
      );
      const allowed = current >= 1;
      tokens.set(key, allowed ? current - 1 : current);
      updatedAt.set(key, at);
      return allowed;
    },
  };
}

/**
 * The rate-limit key for a request: the first hop of the forwarded chain
 * when the ingress supplies one, otherwise the socket address.
 *
 * The deployment contract puts an ingress in front of every instance and
 * the ingress sets `X-Forwarded-For`, so public traffic is keyed per
 * client. Direct private-network callers (which the endpoint trust model
 * already includes) can spoof the header to pick fresh keys — accepted,
 * because this limiter is the secondary defense, not the boundary.
 */
export function requestClientKey(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const raw =
    typeof forwarded === 'string'
      ? forwarded
      : Array.isArray(forwarded)
        ? forwarded.join(',')
        : '';
  const first = raw.split(',')[0]?.trim();
  if (first !== undefined && first !== '') {
    return first;
  }
  return req.socket.remoteAddress ?? 'unknown';
}

/**
 * Express middleware over a token bucket.
 *
 * Every request consumes one token for its key; an empty bucket answers
 * `429 Too Many Requests` with a `Retry-After: 1` hint. When
 * `penaltyStatuses` is set, a response with one of those statuses drains
 * `penaltyCount` additional tokens for the same key once it finishes.
 */
export function createRateLimitMiddleware(input: {
  bucket: TokenBucket;
  key?: (req: Request) => string;
  penaltyStatuses?: number[];
  penaltyCount?: number;
}): RequestHandler {
  const key = input.key ?? requestClientKey;
  const penaltyStatuses = input.penaltyStatuses ?? [];
  const penaltyCount = input.penaltyCount ?? 0;

  return (req, res, next) => {
    if (!input.bucket.take(key(req))) {
      res.setHeader('Retry-After', '1');
      res.status(429).json({
        code: 'TooManyRequests',
        error: 'Too many requests',
      });
      return;
    }
    if (penaltyCount > 0 && penaltyStatuses.length > 0) {
      res.on('finish', () => {
        if (penaltyStatuses.includes(res.statusCode)) {
          // Drain the penalty; the bucket may already be empty, in which
          // case the take calls are no-ops that simply return false.
          for (let i = 0; i < penaltyCount; i += 1) {
            input.bucket.take(key(req));
          }
        }
      });
    }
    next();
  };
}
