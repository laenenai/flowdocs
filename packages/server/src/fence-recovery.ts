/**
 * Fence-recovery room reconciliation (remediation of the partition-drill
 * convergence gap).
 *
 * A room can SURVIVE a fence trip in memory. The fence closes every
 * collaboration socket at trip time, and a room then unloads through the
 * normal close path — but that path runs one final debounced store
 * first, and when the trip coincides with a dependency outage (exactly
 * the two-sided partition shape: Postgres unreachable on the minority
 * side) that store FAILS, and Hocuspocus deliberately keeps the room
 * loaded ("Document stays in memory to avoid data loss"). Such a room
 * missed every Redis publish of the outage window — pub/sub does not
 * replay — and the extension's own resync only fires when ITS clients
 * observe a reconnect, which a silently blackholed partition never
 * produces. Without intervention the instance re-admits readiness after
 * the heal and serves the surviving room's stale state indefinitely.
 *
 * Recovery therefore reconciles by RELOAD: every room that is still
 * loaded at a fence recovery is flushed through the merge-guarded store
 * (nothing is dropped — a room may hold state no store has accepted
 * yet, and nothing regresses, because a dominated state is skipped) and
 * then unloaded, so the next connection loads current truth from
 * Postgres through the normal load path.
 *
 * The core is pure dependency injection so the policy is unit-testable;
 * the production wiring in index.ts runs it on every fence recovery
 * (the Redis heartbeat's and the Postgres monitor's), keeps the
 * admission gate and /ws/ready closed while a pass is in flight, and
 * retries a room whose flush failed on the next recovery transition —
 * a room that cannot be flushed is KEPT (unsaved state is never
 * dropped), never destroyed.
 */

export type RecoveringRoom = {
  documentId: string;
  /** Persist the room's current state (merge-guarded). */
  flush(): Promise<void>;
  /** Remove the room so the next connection reloads from Postgres. */
  unload(): Promise<void>;
};

export type FenceRecoveryInput = {
  loadedRooms(): RecoveringRoom[];
};

export type FenceRecoveryResult = {
  evicted: string[];
  /** Rooms whose flush or unload failed; still loaded, retried later. */
  kept: string[];
};

/**
 * The pure recovery-eviction policy: flush then unload every surviving
 * room, one at a time (per-room failures are contained — one bad room
 * never blocks the rest), keeping (never destroying) a room that
 * cannot be flushed.
 */
export async function reconcileRoomsAtFenceRecovery(
  input: FenceRecoveryInput,
): Promise<FenceRecoveryResult> {
  const evicted: string[] = [];
  const kept: string[] = [];
  for (const room of input.loadedRooms()) {
    try {
      // Flush FIRST: unloading without the flush would silently DROP
      // the room's unsaved state — the exact thing keeping it in
      // memory protects. The store's dominance/merge guard makes the
      // flush safe even against a room that is entirely stale.
      await room.flush();
      await room.unload();
      evicted.push(room.documentId);
    } catch (error) {
      kept.push(room.documentId);
      console.error(
        `fence recovery: room ${room.documentId} could not be reconciled ` +
          `— kept loaded (unsaved state is never dropped); the next ` +
          `fence recovery retries`,
        error,
      );
    }
  }
  return {evicted, kept};
}
