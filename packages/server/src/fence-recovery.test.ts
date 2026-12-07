// Fence-recovery room reconciliation (partition-drill remediation): a
// room whose unload store failed during an outage SURVIVES the fence in
// memory (Hocuspocus keeps it — "document stays in memory to avoid
// data loss"), misses every Redis publish of the outage window, and is
// served stale after the gate re-admits unless recovery reconciles it.
// The policy: at every fence recovery, flush each surviving room through
// the merge-guarded store, then unload it — the next connection loads
// current truth from Postgres. A room that cannot be flushed is KEPT:
// unloading it would drop its unsaved state.

import {describe, expect, it, vi, type Mock} from 'vitest';

import {
  reconcileRoomsAtFenceRecovery,
  type RecoveringRoom,
} from './fence-recovery.js';

function room(
  documentId: string,
  overrides: {
    /** Replaces the default no-op flush (e.g. a rejection). */
    flush?: () => Promise<void>;
    /** Replaces the default no-op unload (e.g. a rejection). */
    unload?: () => Promise<void>;
  } = {},
): RecoveringRoom & {
  flush: Mock<() => Promise<void>>;
  unload: Mock<() => Promise<void>>;
} {
  return {
    documentId,
    flush: vi.fn(overrides.flush ?? (async () => {})),
    unload: vi.fn(overrides.unload ?? (async () => {})),
  };
}

describe('reconcileRoomsAtFenceRecovery', () => {
  it('flushes then unloads every surviving room (reload before any client is served)', async () => {
    const rooms = [room('doc-1'), room('doc-2')];
    const result = await reconcileRoomsAtFenceRecovery({
      loadedRooms: () => rooms,
    });
    expect(result).toEqual({evicted: ['doc-1', 'doc-2'], kept: []});
    for (const r of rooms) {
      expect(r.flush).toHaveBeenCalledTimes(1);
      expect(r.unload).toHaveBeenCalledTimes(1);
      // Flush FIRST: unloading without the flush would drop unsaved state.
      expect(r.flush.mock.invocationCallOrder[0]).toBeLessThan(
        r.unload.mock.invocationCallOrder[0],
      );
    }
  });

  it('keeps a room whose flush fails — unsaved state is never dropped', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = room('doc-stuck', {
      flush: async () => {
        throw new Error('postgres still down');
      },
    });
    const healthy = room('doc-ok');
    const result = await reconcileRoomsAtFenceRecovery({
      loadedRooms: () => [failing, healthy],
    });
    expect(result).toEqual({evicted: ['doc-ok'], kept: ['doc-stuck']});
    expect(failing.unload).not.toHaveBeenCalled();
    expect(healthy.unload).toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('doc-stuck'),
      expect.any(Error),
    );
  });

  it('keeps a room whose unload fails and continues with the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stuck = room('doc-unload-stuck', {
      unload: async () => {
        throw new Error('unload rejected');
      },
    });
    const other = room('doc-other');
    const result = await reconcileRoomsAtFenceRecovery({
      loadedRooms: () => [stuck, other],
    });
    expect(result).toEqual({evicted: ['doc-other'], kept: ['doc-unload-stuck']});
    expect(stuck.flush).toHaveBeenCalled();
    expect(other.unload).toHaveBeenCalled();
  });

  it('reconciles nothing when no room survived the fence', async () => {
    const result = await reconcileRoomsAtFenceRecovery({loadedRooms: () => []});
    expect(result).toEqual({evicted: [], kept: []});
  });
});
