// Room-generation reconciliation (review I4): the pure sweep policy. A
// live room is not covered by the DEK TTL, so rooms whose lifecycle
// notification was lost (failed post-commit pg_notify, or a LISTEN
// connection that dropped) must be evicted by a generation check against
// the database: a missing documents row = deleted; a document_keys
// key_version that no longer matches the cached DEK's version = rotated.

import {describe, expect, it, vi} from 'vitest';

import {reconcileLoadedRooms} from './room-reconciliation.js';

function input(overrides: Partial<Parameters<typeof reconcileLoadedRooms>[0]> = {}) {
  const evicted: Array<{documentId: string; reason: string}> = [];
  const base = {
    rooms: [] as string[],
    lookup: vi.fn(async () => null),
    cachedKeyVersion: vi.fn(() => null),
    evict: (documentId: string, reason: 'deleted' | 'key-rotated') => {
      evicted.push({documentId, reason});
    },
    ...overrides,
  };
  return {input: base, evicted};
}

describe('reconcileLoadedRooms', () => {
  it('evicts a room whose document row is gone (missed delete)', async () => {
    const {input: base, evicted} = input({
      rooms: ['doc-1', 'doc-2'],
      lookup: vi.fn(async (documentId: string) =>
        documentId === 'doc-1'
          ? {exists: false, keyVersion: null}
          : {exists: true, keyVersion: 3},
      ),
      // The healthy room must hold a LIVE cache entry: under the
      // post-I4-remediation policy a room with no cached version is
      // evicted as unproven, so "untouched" means the versions match.
      cachedKeyVersion: vi.fn((documentId: string) =>
        documentId === 'doc-2' ? 3 : null,
      ),
    });
    const result = await reconcileLoadedRooms(base);
    expect(evicted).toEqual([{documentId: 'doc-1', reason: 'deleted'}]);
    expect(result.evicted).toEqual([{documentId: 'doc-1', reason: 'deleted'}]);
    // The healthy room is untouched.
    expect(base.lookup).toHaveBeenCalledWith('doc-2');
  });

  it('evicts a room whose cached key version no longer matches (missed rotation)', async () => {
    const {input: base, evicted} = input({
      rooms: ['doc-rotated', 'doc-current'],
      lookup: vi.fn(async (documentId: string) => ({
        exists: true,
        // Both documents now wrap under version 5.
        keyVersion: 5,
      })),
      cachedKeyVersion: vi.fn((documentId: string) =>
        documentId === 'doc-rotated' ? 4 : 5,
      ),
    });
    const result = await reconcileLoadedRooms(base);
    expect(evicted).toEqual([
      {documentId: 'doc-rotated', reason: 'key-rotated'},
    ]);
    expect(result.evicted).toHaveLength(1);
  });

  it('evicts a room whose cached key version is unavailable (missed rotation + cache expired)', async () => {
    // Security policy (remediation of review I4): once the 60 s DEK cache
    // entry expires, an unproven room reads as null and the OLD policy
    // skipped it — so a missed `key-rotated` notification left a live room
    // serving pre-rotation decrypted state indefinitely. The room is now
    // evicted instead: reconnect for safety. The client reconnect reopens
    // the room through the normal load path, which decrypts under the
    // CURRENT key (and refreshes the cache), so a healthy room pays one
    // reconnect per sweep interval at worst.
    const {input: base, evicted} = input({
      rooms: ['doc-stale', 'doc-live'],
      lookup: vi.fn(async () => ({exists: true, keyVersion: 9})),
      cachedKeyVersion: vi.fn((documentId: string) =>
        documentId === 'doc-live' ? 9 : null,
      ),
    });
    const result = await reconcileLoadedRooms(base);
    expect(evicted).toEqual([
      {documentId: 'doc-stale', reason: 'key-rotated'},
    ]);
    expect(result.evicted).toEqual([
      {documentId: 'doc-stale', reason: 'key-rotated'},
    ]);
  });

  it('leaves a room alone when the database key version itself is unknown', async () => {
    // No document_keys row (or an unreadable one): there is no known truth
    // to reconcile against, so the sweep cannot prove the room stale — the
    // same fail-quiet containment a failed lookup gets. This is not the
    // expired-cache case: the database side is the unknown here.
    const {input: base, evicted} = input({
      rooms: ['doc-1'],
      lookup: vi.fn(async () => ({exists: true, keyVersion: null})),
      cachedKeyVersion: vi.fn(() => 4),
    });
    await reconcileLoadedRooms(base);
    expect(evicted).toEqual([]);
  });

  it('contains a lookup failure per room and keeps sweeping the rest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const {input: base, evicted} = input({
      rooms: ['doc-broken', 'doc-gone'],
      lookup: vi.fn(async (documentId: string) => {
        if (documentId === 'doc-broken') {
          throw new Error('connection refused');
        }
        return {exists: false, keyVersion: null};
      }),
    });
    const result = await reconcileLoadedRooms(base);
    expect(evicted).toEqual([{documentId: 'doc-gone', reason: 'deleted'}]);
    expect(result.evicted).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('doc-broken'),
      expect.any(Error),
    );
  });

  it('skips rooms the lookup cannot resolve (treated as unknown, not deleted)', async () => {
    const {input: base, evicted} = input({
      rooms: ['doc-1'],
      lookup: vi.fn(async () => null),
    });
    await reconcileLoadedRooms(base);
    expect(evicted).toEqual([]);
  });

  it('evicts nothing when every generation matches', async () => {
    const {input: base, evicted} = input({
      rooms: ['doc-1', 'doc-2', 'doc-3'],
      lookup: vi.fn(async () => ({exists: true, keyVersion: 2})),
      cachedKeyVersion: vi.fn(() => 2),
    });
    const result = await reconcileLoadedRooms(base);
    expect(evicted).toEqual([]);
    expect(result.evicted).toEqual([]);
  });
});
