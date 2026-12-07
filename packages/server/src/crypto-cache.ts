import type {WrappedKey} from './crypto-types.js';

export type DekCacheOptions = {
  ttlMs: number;
  maxEntries: number;
  /** Defaults to ttlMs. Use 0 to disable the periodic sweep. */
  sweepIntervalMs?: number;
  /** Test seam for deterministic expiry. */
  now?: () => number;
};

export type DekCache = {
  get(documentId: string, wrapped: WrappedKey): Buffer | null;
  set(documentId: string, wrapped: WrappedKey, dek: Buffer): void;
  clear(documentId?: string): void;
  sweep(): void;
  readonly size: number;
  /** Stop the periodic sweep timer. The cache remains usable. */
  stop(): void;
  /** Test-only view of the cache's private copy; callers must not use it. */
  inspectForTests(documentId: string): Buffer | null;
  /**
   * The key version of a live cache entry, or null when there is none.
   * The room-reconciliation sweep compares it against the database's
   * current `document_keys.key_version` to detect a rotation whose
   * notification was lost (an expired entry reads as null — the TTL
   * bounds that staleness).
   */
  cachedKeyVersion(documentId: string): number | null;
};

type CacheEntry = WrappedKey & {
  dek: Buffer;
  expiresAt: number;
};

function zero(buffer: Buffer): void {
  buffer.fill(0);
}

/**
 * Bounded in-memory DEK cache. Every removal path zeroes the raw key, and a
 * periodic unref'd sweep bounds retention even when no request touches a key.
 */
export function createDekCache(options: DekCacheOptions): DekCache {
  if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
    throw new Error('DEK cache ttlMs must be positive');
  }
  if (!Number.isInteger(options.maxEntries) || options.maxEntries <= 0) {
    throw new Error('DEK cache maxEntries must be a positive integer');
  }
  const now = options.now ?? Date.now;
  const sweepIntervalMs = options.sweepIntervalMs ?? options.ttlMs;
  if (!Number.isFinite(sweepIntervalMs) || sweepIntervalMs < 0) {
    throw new Error('DEK cache sweepIntervalMs must be zero or positive');
  }

  const entries = new Map<string, CacheEntry>();

  function remove(documentId: string): void {
    const entry = entries.get(documentId);
    if (entry === undefined) {
      return;
    }
    zero(entry.dek);
    entries.delete(documentId);
  }

  function get(documentId: string, wrapped: WrappedKey): Buffer | null {
    const entry = entries.get(documentId);
    if (entry === undefined) {
      return null;
    }
    if (entry.expiresAt <= now()) {
      remove(documentId);
      return null;
    }
    if (
      entry.wrapped !== wrapped.wrapped ||
      entry.keyVersion !== wrapped.keyVersion ||
      entry.provider !== wrapped.provider
    ) {
      remove(documentId);
      return null;
    }
    // Hand out a copy so expiry/eviction/clear can never zero a buffer that
    // an in-flight caller still holds.
    return Buffer.from(entry.dek);
  }

  function set(documentId: string, wrapped: WrappedKey, dek: Buffer): void {
    remove(documentId);
    while (entries.size >= options.maxEntries) {
      const oldest = entries.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      remove(oldest);
    }
    entries.set(documentId, {
      ...wrapped,
      // The cache owns a private copy. Callers keep ownership of their buffer.
      dek: Buffer.from(dek),
      expiresAt: now() + options.ttlMs,
    });
  }

  function clear(documentId?: string): void {
    if (documentId !== undefined) {
      remove(documentId);
      return;
    }
    for (const id of [...entries.keys()]) {
      remove(id);
    }
  }

  function sweep(): void {
    const current = now();
    for (const [id, entry] of [...entries.entries()]) {
      if (entry.expiresAt <= current) {
        remove(id);
      }
    }
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  if (sweepIntervalMs > 0) {
    timer = setInterval(sweep, sweepIntervalMs);
    timer.unref();
  }

  return {
    get,
    set,
    clear,
    sweep,
    get size(): number {
      return entries.size;
    },
    inspectForTests(documentId: string): Buffer | null {
      return entries.get(documentId)?.dek ?? null;
    },
    cachedKeyVersion(documentId: string): number | null {
      return entries.get(documentId)?.keyVersion ?? null;
    },
    stop(): void {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
