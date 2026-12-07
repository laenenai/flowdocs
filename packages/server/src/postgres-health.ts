/**
 * Background Postgres health monitor and collaboration fence.
 *
 * Readiness alone cannot protect collaboration from a Postgres outage:
 * readiness is only polled, existing sockets stay open, and a live room
 * keeps accepting edits that no snapshot can ever commit — the instance
 * would silently pretend the document is durable. The design therefore
 * requires existing collaboration sockets to be closed with 1013 while
 * Postgres is unavailable ("Existing collaboration sockets are closed
 * with 1013 rather than left editing state that cannot be persisted").
 *
 * The monitor probes on a DEDICATED, bounded client — never the shared
 * pool: a pooled `SELECT 1` against dead-but-not-closed connections
 * hangs (observed in the partition/postgres-failover chaos runs), while
 * this probe is bounded by `connectionTimeout`/`statement_timeout` and
 * cannot wedge anything. The probe cadence is the fence's detection
 * bound: `misses` consecutive failures fence collaboration; `recoveries`
 * consecutive successes re-admit it. Like the Redis heartbeat, the
 * monitor is fail-closed at both edges: it starts UNHEALTHY until the
 * first successful probe, and while unhealthy every further failed probe
 * re-fires `onUnhealthy` so nothing that slipped in survives the window.
 *
 * Readiness reads the monitor's cached state instead of issuing its own
 * unbounded `SELECT 1`, so `/api/ready` and `/ws/ready` answer — false —
 * during an outage instead of hanging on a dead connection.
 */

import pg from 'pg';

import {postgresProbeFailures} from './metrics.js';

export type PostgresHealth = {
  start(): void;
  stop(): Promise<void>;
  isHealthy(): boolean;
  /** The last probe failure message, for readiness diagnostics. */
  lastError(): string | undefined;
};

export type PostgresHealthMonitor = ReturnType<
  typeof createPostgresHealthMonitor
>;

export const POSTGRES_FENCE_CLOSE_REASON = 'postgres unavailable';

/**
 * The fence close code for a Postgres outage: the same "try again later"
 * code the Redis fence uses, with the dependency named in the reason.
 */
export const POSTGRES_FENCE_CLOSE_CODE = 1013;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The production probe: one long-lived DEDICATED client (never a pooled
 * one) with `connectionTimeoutMillis`/`statement_timeout` bounds, so an
 * outage fails the probe in bounded time instead of hanging. The client is
 * destroyed on any failure so a half-dead socket can never mask recovery —
 * the next probe reconnects through the same DSN (a load balancer routes
 * it to the current primary).
 */
export function createDedicatedClientProbe(input: {
  connectionString: string;
  probeTimeoutMs: number;
}): () => Promise<void> {
  let client: pg.Client | null = null;
  return async () => {
    try {
      if (client === null) {
        client = new pg.Client({
          connectionString: input.connectionString,
          connectionTimeoutMillis: input.probeTimeoutMs,
          statement_timeout: input.probeTimeoutMs,
          query_timeout: input.probeTimeoutMs,
        });
        // The client is recreated per outage; its socket-level errors are
        // always contained inside the probe, so a raw 'error' listener is
        // only needed to keep Node from treating an async throw as fatal.
        client.on('error', () => undefined);
        await client.connect();
      }
      await client.query('SELECT 1');
    } catch (error) {
      // The connection's state is unknown: always start the next probe
      // from a fresh client.
      const dying = client;
      client = null;
      await dying?.end().catch(() => undefined);
      throw error;
    }
  };
}

/**
 * Creates the monitor. `connectionString` is the same DSN the pool uses
 * (a load balancer routes it to the current primary), so a failover is
 * recovered with no client-side rewiring, exactly like the pool.
 *
 * `probeOnce` is the injection seam for tests; production gets the
 * dedicated bounded client probe above.
 */
export function createPostgresHealthMonitor(input: {
  connectionString: string;
  intervalMs: number;
  /** Consecutive failed probes before the fence trips. */
  misses: number;
  /** Consecutive successful probes before the fence re-admits. */
  recoveries: number;
  /** Bound for connect + statement time on the probe client. */
  probeTimeoutMs: number;
  onUnhealthy(): void;
  onRecovered(): void;
  probeOnce?: () => Promise<void>;
}): PostgresHealth {
  if (!Number.isInteger(input.misses) || input.misses < 1) {
    throw new Error('postgres health monitor misses must be >= 1');
  }
  if (!Number.isInteger(input.recoveries) || input.recoveries < 1) {
    throw new Error('postgres health monitor recoveries must be >= 1');
  }
  const probeOnce =
    input.probeOnce ??
    createDedicatedClientProbe({
      connectionString: input.connectionString,
      probeTimeoutMs: input.probeTimeoutMs,
    });
  // Fail-closed start: healthy only once a probe has succeeded.
  let healthy = false;
  let lastFailure: string | undefined;
  let failures = 0;
  let successes = 0;
  let stopped = true;
  let probing: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopping: Promise<void> | null = null;

  async function runProbe(): Promise<void> {
    try {
      await probeOnce();
    } catch (error) {
      lastFailure = errorMessage(error);
      failures += 1;
      successes = 0;
      if (failures >= input.misses) {
        const wasHealthy = healthy;
        healthy = false;
        postgresProbeFailures.inc();
        try {
          input.onUnhealthy();
        } catch (error) {
          console.error(
            'postgres health: onUnhealthy callback failed',
            error,
          );
        }
        if (wasHealthy) {
          console.error(
            `postgres health: ${failures} consecutive probe failure(s) — ` +
              `postgres unhealthy, collaboration fenced (${lastFailure})`,
          );
        }
      }
      return;
    }
    failures = 0;
    const wasUnhealthy = !healthy;
    if (wasUnhealthy) {
      successes += 1;
      if (successes >= input.recoveries) {
        healthy = true;
        successes = 0;
        try {
          input.onRecovered();
        } catch (error) {
          console.error(
            'postgres health: onRecovered callback failed',
            error,
          );
        }
        console.log(
          'postgres health: probe succeeded — postgres healthy, readiness re-admits the instance',
        );
      }
    }
  }

  function tick(): Promise<void> {
    // Never overlap probes: a slow probe rides the next tick instead of
    // piling up.
    probing ??= runProbe().finally(() => {
      probing = null;
    });
    return probing;
  }

  return {
    start() {
      if (!stopped) {
        return;
      }
      stopped = false;
      timer = setInterval(() => {
        void tick();
      }, input.intervalMs);
      // Probe immediately: the fail-closed start resolves to healthy (or
      // starts counting failures) without waiting a whole interval.
      void tick();
    },
    async stop() {
      if (stopping !== null) {
        return stopping;
      }
      stopping = (async () => {
        stopped = true;
        if (timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
        await probing?.catch(() => undefined);
      })();
      return stopping;
    },
    isHealthy() {
      return healthy;
    },
    lastError() {
      return lastFailure;
    },
  };
}
