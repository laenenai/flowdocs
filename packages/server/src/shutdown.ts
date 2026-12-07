/**
 * Graceful drain and shutdown.
 *
 * On the first signal the instance drains — readiness fails, so the
 * ingress has `delayMs` to remove it — then the sequence closes the API
 * and WS-health listeners, flushes every pending Hocuspocus store, closes
 * the remaining collaboration sockets with the contract-mandated 1012
 * (service restart) and a reconnect hint, destroys the collaboration
 * server, flushes coalesced history, ends the pool, and exits. A
 * watchdog bounds the whole envelope (the drain delay included): if any
 * step stalls, it logs and exits 1, so the process always stops inside
 * the orchestrator's kill timeout (Nomad `kill_timeout` 90s sits above
 * the 80s default `SHUTDOWN_TIMEOUT_MS`).
 *
 * Every dependency is injected, so the sequence is unit-testable with
 * fakes: `index.ts` wires the real listeners, Hocuspocus handles, and
 * `process.exit`.
 */

import {beginDrain, type InstanceState} from './instance.js';
import {
  fenceCollaborationConnections,
  type FencedConnection,
} from './redis-health.js';

export type ShutdownDeps = {
  instance: InstanceState;
  httpServer: {close(cb: () => void): void};
  wsHealthServer: {close(cb: () => void): void};
  hocuspocus: {
    flushPendingStores(): void;
    closeConnections(): void;
    destroy(): Promise<void>;
  };
  history: {flushAll(): Promise<void>};
  pool: {end(): Promise<void>};
  delayMs: number;
  timeoutMs: number;
  exit(code: number): void;
};

/** Resolves once the listener has stopped accepting connections. */
function close(server: {close(cb: () => void): void}): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/** The drain delay: the window the ingress has to remove the instance. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function run(deps: ShutdownDeps, signal: string): Promise<void> {
  console.log(`\n${signal}: shutting down…`);

  // The watchdog bounds the whole envelope — the drain delay included. It
  // is deliberately referenced, not unref'd: on a stalled teardown whose
  // other handles are already gone, an unref'd timer would never fire and
  // the empty loop would exit 0, silently masking the stall. Every
  // completion path below clears it.
  const watchdog = setTimeout(() => {
    console.error(
      `${signal}: shutdown did not complete within ${deps.timeoutMs}ms — exiting`,
    );
    deps.exit(1);
  }, deps.timeoutMs);

  try {
    // 1. Drain first, before anything closes: readiness fails from here
    //    on, so the ingress removes the instance during the delay below.
    beginDrain(deps.instance);
    console.log(
      `${signal}: draining ${deps.delayMs}ms for the ingress to remove the instance`,
    );
    await sleep(deps.delayMs);

    // 2. Stop accepting new API requests and WS-health probes.
    await close(deps.httpServer);
    await close(deps.wsHealthServer);

    // 3. Flush every debounced store now so no accepted edit is lost,
    //    then close the remaining collaboration sockets.
    deps.hocuspocus.flushPendingStores();
    deps.hocuspocus.closeConnections();

    // 4. destroy() waits for the rooms to unload — the stores flushed
    //    above run to completion inside it — then history flushes what
    //    it coalesced, and the pool that carries both ends last.
    await deps.hocuspocus.destroy();
    await deps.history.flushAll();
    await deps.pool.end();

    deps.exit(0);
  } catch (error) {
    console.error(`${signal}: shutdown step failed — exiting`, error);
    deps.exit(1);
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * Creates the signal handler that runs the drain-and-teardown sequence.
 * Re-entry guarded: a second signal while the sequence is running awaits
 * the same in-flight shutdown instead of restarting it (an ingress may
 * send SIGTERM after SIGINT, or Ctrl+C is pressed twice).
 */
export function createShutdown(
  deps: ShutdownDeps,
): (signal: string) => Promise<void> {
  let running: Promise<void> | undefined;
  return (signal: string): Promise<void> => {
    running ??= run(deps, signal);
    return running;
  };
}

/** The deployment contract's shutdown close: 1012 (service restart). */
export const SHUTDOWN_CLOSE_CODE = 1012;
export const SHUTDOWN_CLOSE_REASON = 'service restart — reconnecting';

/**
 * Closes every remaining collaboration connection the way the deployment
 * contract mandates — code 1012 (service restart) with a reconnect hint —
 * which Hocuspocus's own `closeConnections()` cannot do: it passes its
 * private 4205 "Reset Connection" event, and `Connection.close(event)` is
 * protocol-level only (library cleanup; it discards the code and never
 * closes the raw socket). Reuses the heartbeat fence's dual close: the
 * protocol-level `Connection.close` per connection so cleanup hooks run,
 * plus the real `1012` close frame on each distinct raw socket, so
 * clients genuinely reconnect. Returns the number of sockets closed.
 */
export function closeRemainingConnections<C extends FencedConnection>(
  server: {documents: Map<string, {connections: Map<C, unknown>}>},
): number {
  return fenceCollaborationConnections(
    server,
    SHUTDOWN_CLOSE_CODE,
    SHUTDOWN_CLOSE_REASON,
  );
}
