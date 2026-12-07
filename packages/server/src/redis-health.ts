/**
 * Application-level heartbeat fence for the Redis subscription.
 *
 * A live Redis socket is not a live subscription: the connection can answer
 * `PING` while document fan-out is blackholed. Delivery can only be proven
 * by round-tripping a message, so the instance publishes its own id on a
 * dedicated control channel every `intervalMs` and expects its subscription
 * to echo it back. Any message on the channel means delivery works;
 * `misses` consecutive silent intervals mean it does not, and the fence
 * trips.
 *
 * The fence is fail-closed at both edges:
 *
 *   - it starts UNREADY: until the first echo is observed, `isHealthy()`
 *     is false, so readiness must not admit the instance and the
 *     collaboration gate rejects new connections — a boot-time Redis
 *     outage can never be masked by an optimistic default;
 *   - once tripped, it re-fires `onUnhealthy` on EVERY further silent
 *     tick, so a connection that slipped in during the unhealthy window
 *     (an ingress race, a direct dial) is re-fenced instead of
 *     persisting until recovery.
 *
 * Recovery reconciliation (documented bounded equivalent of per-room
 * SyncStep1 re-negotiation): the fence closes every collaboration
 * connection at trip time — protocol-level plus the raw 1013 frame per
 * distinct socket — keeps rejecting and re-fencing while unhealthy, and
 * re-admits only after a fresh echo proves delivery again. Because every
 * room's connections died at trip time, rooms unload and reopen after
 * recovery through the normal load path (Postgres state plus the Redis
 * extension's initial peer sync) — the path the multi-instance e2e and
 * the redis-blackhole / redis-failover chaos modes assert end to end
 * (documents resync, fan-out resumes, history stays deduplicated).
 */
export type RedisHealth = {
  start(): void;
  stop(): Promise<void>;
  isHealthy(): boolean;
};

/**
 * The control channel an instance echoes its heartbeat on. The channel is
 * named after the instance itself, so only the instance's own publishes —
 * and a deliberately misbehaving peer — can land there.
 */
function heartbeatChannel(instanceId: string): string {
  return `hocuspocus:health:${instanceId}`;
}

/**
 * The per-document connection shape the fence walks: the protocol-level
 * `close` the library's cleanup hooks fire on, and the raw socket that
 * carries the real close frame.
 */
export type FencedConnection = {
  close(event?: {code: number; reason: string}): void;
  webSocket: {close(code?: number, reason?: string): void};
};

/**
 * Closes every collaboration connection on the server with `code`.
 *
 * Hocuspocus's `Connection.close(event)` is protocol-level only: it removes
 * the connection from its document, fires the library's `onClose` hooks,
 * and sends a binary close message carrying just the `reason` — it discards
 * `code` and never calls `websocket.close(code, reason)`. The fence needs
 * both: the protocol close so library cleanup runs, and a real `code` close
 * frame on each **distinct raw socket** (one socket can host connections to
 * several documents, so the sockets are deduplicated) so the client
 * reconnects instead of lingering on a fenced instance.
 *
 * Every close is guarded individually: one broken connection or socket is
 * logged and skipped, never allowed to leave the rest un-fenced. Returns
 * the number of distinct sockets closed.
 */
export function fenceCollaborationConnections<C extends FencedConnection>(
  server: {documents: Map<string, {connections: Map<C, unknown>}>},
  code: number,
  reason: string,
): number {
  const sockets = new Set<FencedConnection['webSocket']>();
  for (const document of [...server.documents.values()]) {
    for (const connection of [...document.connections.keys()]) {
      try {
        connection.close({code, reason});
      } catch (error) {
        console.error('redis heartbeat: protocol close failed', error);
      }
      // Collected even when the protocol close threw: a connection whose
      // cleanup failed is exactly one whose socket must still die.
      sockets.add(connection.webSocket);
    }
  }
  let closed = 0;
  for (const socket of sockets) {
    try {
      socket.close(code, reason);
      closed += 1;
    } catch (error) {
      console.error('redis heartbeat: socket close failed', error);
    }
  }
  return closed;
}

export function createRedisHeartbeat(input: {
  instanceId: string;
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string, handler: (payload: string) => void): Promise<void>;
  intervalMs: number;
  misses: number;
  onUnhealthy(): void;
  /** Fires once on the unhealthy → healthy transition (a fresh echo). */
  onRecovered?(): void;
  /**
   * Rebuilds the transport (fresh connections, fresh DNS) while the
   * fence is unhealthy. Dead-but-silent connections never error on
   * their own — a partition that blackholes the path or reassigns the
   * instance's address can leave them established-but-unusable — so
   * recovery must not depend on the old connections failing: the fence
   * recycles on the cadence below and the next echo proves the fresh
   * pair. Recovery itself still requires a real echo; recycling can
   * never fake one.
   */
  recycleTransport?(): Promise<void>;
  /** Minimum spacing between transport recycles while unhealthy. */
  recycleIntervalMs?: number;
}): RedisHealth {
  const channel = heartbeatChannel(input.instanceId);
  // Fail-closed start: healthy only once an echo has been observed.
  // Recovery is always observed through a message, never through the
  // absence of one.
  let healthy = false;
  let missed = 0;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const recycleIntervalMs = input.recycleIntervalMs ?? 30_000;
  let lastRecycleAt = 0;

  function onMessage(_payload: string): void {
    // stop() detaches the handler: a late delivery from a subscription the
    // caller has torn down must not resurrect the fence.
    if (stopped) {
      return;
    }
    // Any message proves the round trip; the payload is not inspected.
    missed = 0;
    if (!healthy) {
      healthy = true;
      try {
        input.onRecovered?.();
      } catch (error) {
        console.error('redis heartbeat: onRecovered callback failed', error);
      }
    }
  }

  function tick(): void {
    // Keep publishing while unhealthy: without an outgoing heartbeat there
    // would be no echo to detect recovery with.
    void input.publish(channel, input.instanceId).catch(() => {
      // Contained: a publish the transport refused to carry can never come
      // back as an echo, so the silent interval below counts it as a miss
      // anyway. The transport reports its own connection faults.
    });
    missed += 1;
    if (missed >= input.misses) {
      // Trips on the first window of `misses` silent intervals and
      // RE-FIRES on every further silent tick while unhealthy: a client
      // that connected during the unhealthy window is fenced on the next
      // tick instead of surviving until recovery.
      healthy = false;
      try {
        input.onUnhealthy();
      } catch (error) {
        // The fence must survive a broken callback: crashing the process
        // over its own error handling would defeat the fence's purpose.
        console.error('redis heartbeat: onUnhealthy callback failed', error);
      }
      // The fence is down, so the transport is suspect. Connections can
      // sit established-but-dead through a whole outage (a blackholed
      // path, an address reassignment) and never error on their own, so
      // the fence rebuilds the transport on a bounded cadence: a fresh
      // pair re-resolves, re-connects, and re-subscribes as soon as the
      // network allows, and the next echo — not the recycle itself —
      // marks recovery.
      if (
        input.recycleTransport !== undefined &&
        Date.now() - lastRecycleAt >= recycleIntervalMs
      ) {
        lastRecycleAt = Date.now();
        void input.recycleTransport().catch((error) => {
          // Contained: the old pair may still recover on its own, and the
          // next unhealthy tick retries the recycle.
          console.error('redis heartbeat: transport recycle failed', error);
        });
      }
    }
  }

  return {
    start() {
      if (stopped || timer !== undefined) {
        return;
      }
      // A rejected subscribe is contained the same way as a publish: a
      // deaf subscription simply accumulates misses until the fence trips.
      void input.subscribe(channel, onMessage).catch(() => {});
      timer = setInterval(tick, input.intervalMs);
    },
    async stop() {
      // The transport-level UNSUBSCRIBE belongs to the caller that owns the
      // connections (index.ts disconnects the pub/sub pair on shutdown);
      // this interface has no unsubscribe hook, so the handler is made
      // inert instead. The timer stops, the last known health is kept.
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    isHealthy() {
      return healthy;
    },
  };
}
