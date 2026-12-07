/**
 * Room-generation reconciliation sweep (review I4).
 *
 * Lifecycle notifications are best-effort: a post-commit `pg_notify` can
 * fail, and the LISTEN connection can drop. The DEK cache has a TTL
 * backstop, but a LIVE ROOM is not covered by any TTL — a room that
 * outlives a missed delete keeps serving (and accepting edits to) a
 * document that no longer exists, and a room that outlives a missed
 * rotation keeps serving state wrapped under the old key.
 *
 * The sweep is the room-generation check that bounds both gaps. A room's
 * "generation" is (existence, key version): every `intervalMs` (default
 * the DEK TTL — 60 s, the same bound the cache already accepts) each
 * loaded room is compared against the database — a missing `documents`
 * row means the document was deleted while the notification was lost, and
 * a `document_keys.key_version` that no longer matches the cached DEK's
 * version means the key was rotated. Both evict the room (close its
 * connections); the normal reconnect flow then reopens it against the
 * current truth — or refuses to, for a deleted document.
 *
 * The core is pure dependency injection so the policy is unit-testable;
 * `startRoomReconciliation` is the production wiring over the pool,
 * Hocuspocus, and the DEK cache.
 *
 * Rotation policy (remediation of review I4): a room whose cached DEK
 * version is UNAVAILABLE (null — the 60 s TTL expired or the entry was
 * invalidated) is evicted, not skipped. The cache TTL never covered live
 * rooms, so the skip left a room that missed the `key-rotated`
 * notification serving pre-rotation decrypted state indefinitely. The
 * database's `document_keys.key_version` is the truth the room is
 * reconciled against; when THAT is unknown (no key row), the sweep cannot
 * prove anything and the room stays (fail-quiet containment, like a
 * failed lookup). The accepted cost: an idle room — no edit, no load,
 * nothing refreshing the cache — is closed once per sweep interval and
 * its clients reconnect. That is the deliberate trade: reconnect for
 * safety rather than serve a room whose key state cannot be proven.
 */

import {clearDocumentKeyCache, getCachedDocumentKeyVersion} from './crypto.js';
import {pool} from './db-pool.js';

export type RoomGeneration = {
  exists: boolean;
  keyVersion: number | null;
};

export type ReconcileRoomsInput = {
  /** The currently loaded room ids (Hocuspocus document names). */
  rooms: string[];
  /** Reads one document's generation from the database. */
  lookup(documentId: string): Promise<RoomGeneration | null>;
  /** The cached DEK's key version, or null when no live entry exists. */
  cachedKeyVersion(documentId: string): number | null;
  /** Evicts one room (closes its connections). */
  evict(documentId: string, reason: 'deleted' | 'key-rotated'): void;
};

export type ReconcileResult = {
  evicted: Array<{documentId: string; reason: 'deleted' | 'key-rotated'}>;
};

/**
 * The pure sweep policy. Failures of `lookup` are contained per room: a
 * database error during a sweep must never abort the whole pass (the next
 * sweep retries); a room whose generation cannot be read is left alone
 * this round — the same fail-quiet bound the DEK TTL already provides.
 */
export async function reconcileLoadedRooms(
  input: ReconcileRoomsInput,
): Promise<ReconcileResult> {
  const evicted: ReconcileResult['evicted'] = [];
  for (const documentId of input.rooms) {
    let generation: RoomGeneration | null = null;
    try {
      generation = await input.lookup(documentId);
    } catch (error) {
      console.warn(
        `room reconciliation: could not read the generation of ${documentId}:`,
        error,
      );
      continue;
    }
    if (generation === null) {
      continue;
    }
    if (!generation.exists) {
      input.evict(documentId, 'deleted');
      evicted.push({documentId, reason: 'deleted'});
      continue;
    }
    const cached = input.cachedKeyVersion(documentId);
    if (generation.keyVersion === null) {
      // No known truth on the database side (no document_keys row): the
      // sweep cannot prove this room stale, so it stays — the same
      // fail-quiet containment a failed lookup gets.
      continue;
    }
    if (
      cached === null ||
      cached !== generation.keyVersion
    ) {
      // `cached === null` is the security-critical half of this policy
      // (remediation of review I4): the room's DEK cache entry is gone
      // (TTL expired, or invalidated without the room being closed), so
      // the room's key state is UNPROVEN — a missed `key-rotated`
      // notification would otherwise leave it serving pre-rotation
      // decrypted state indefinitely, because nothing else re-checks a
      // live room against the current key version. Evict: the reconnect
      // reopens the room through the normal load path, which decrypts
      // under the current key. Trade-off: a room whose clients neither
      // edit nor load for a full sweep interval pays one reconnect —
      // reconnect for safety over serving an unproven room.
      input.evict(documentId, 'key-rotated');
      evicted.push({documentId, reason: 'key-rotated'});
    }
  }
  return {evicted};
}

/** Reads a document's generation: existence plus the current key version. */
export async function lookupRoomGeneration(
  documentId: string,
): Promise<RoomGeneration | null> {
  const result = await pool.query<{key_version: number | null}>(
    `SELECT k.key_version
       FROM documents d
       LEFT JOIN document_keys k ON k.document_id = d.id
      WHERE d.id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  // No row: the document is gone (deleted or never existed).
  if (row === undefined) {
    return {exists: false, keyVersion: null};
  }
  return {exists: true, keyVersion: row.key_version};
}

/**
 * The production sweep: runs `reconcileLoadedRooms` over the Hocuspocus
 * room list every `intervalMs`, evicting through the same close path the
 * lifecycle bridge uses. The timer is unref'd (a sweep never keeps the
 * process alive during shutdown); the returned stop() halts it.
 */
export function startRoomReconciliation(input: {
  intervalMs: number;
  loadedRooms(): string[];
  closeRoom(documentId: string): void;
}): {stop(): void; sweepNow(): Promise<ReconcileResult>} {
  async function sweep(): Promise<ReconcileResult> {
    const result = await reconcileLoadedRooms({
      rooms: input.loadedRooms(),
      lookup: lookupRoomGeneration,
      cachedKeyVersion: (documentId) => getCachedDocumentKeyVersion(documentId),
      evict: (documentId, reason) => {
        // A rotated key also invalidates the cached DEK; a deleted one is
        // cleared by the close path's normal flow, but clearing here too
        // costs nothing and keeps the cache truthful immediately.
        clearDocumentKeyCache(documentId);
        input.closeRoom(documentId);
        console.error(
          `room reconciliation: evicted ${documentId} (${reason} — the lifecycle notification was missed)`,
        );
      },
    });
    if (result.evicted.length > 0) {
      console.error(
        `room reconciliation: evicted ${result.evicted.length} room(s) ` +
          `whose lifecycle notification was missed: ${JSON.stringify(result.evicted)}`,
      );
    }
    return result;
  }

  const timer = setInterval(() => {
    void sweep().catch((error: unknown) => {
      console.warn('room reconciliation: sweep failed:', error);
    });
  }, input.intervalMs);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
    },
    sweepNow: sweep,
  };
}
