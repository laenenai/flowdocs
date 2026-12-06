// Graceful shutdown sequence: the first signal drains the instance
// (readiness fails, so the ingress has `delayMs` to remove it), then the
// API and WS-health listeners close, every pending Hocuspocus store is
// flushed, the collaboration sockets close, the server is destroyed,
// history flushes what it coalesced, the pool ends, and the process
// exits — the whole envelope bounded by a watchdog that exits 1 if any
// step stalls, so shutdown always fits inside the orchestrator's kill
// timeout (Nomad `kill_timeout` 90s sits above the 80s default bound).
//
// Every dependency is injected, so the order below is recorded rather
// than observed over real sockets. The drain delay's length is a
// dependency, not a behavior: the suite injects `0` so the awaited
// timer resolves on the next tick, while a `setTimeout` spy marks where
// the sequence waits. The watchdog rides the real clock and is exercised
// for real with a 20ms window in the stall test.

import {afterEach, describe, expect, it, vi} from 'vitest';

import type {InstanceState} from './instance.js';
import {
  closeRemainingConnections,
  createShutdown,
  SHUTDOWN_CLOSE_CODE,
  SHUTDOWN_CLOSE_REASON,
  type ShutdownDeps,
} from './shutdown.js';

const DRAIN_DELAY_MS = 0;
const SHUTDOWN_TIMEOUT_MS = 5000;

function fakeDeps(input: {
  order: string[];
  /** Collects the codes `exit` was called with. */
  exits?: number[];
  /** Overrides the watchdog window (real milliseconds). */
  timeoutMs?: number;
  /** `httpServer.close` never calls back — a stalled teardown step. */
  stallHttpClose?: boolean;
  /** `hocuspocus.destroy` rejects — a failed teardown step. */
  destroyFails?: boolean;
}): ShutdownDeps {
  const {order} = input;
  const exits = input.exits ?? [];

  let isDraining = false;
  const instance: InstanceState = {
    id: 'i-shutdown-test',
    dc: 'dc1',
    dependencies: {},
    get draining() {
      return isDraining;
    },
    set draining(value: boolean) {
      isDraining = value;
      if (value) {
        order.push('drain');
      }
    },
  };

  // The spy marks the drain delay (the one timer the sequence awaits
  // before closing anything) and delegates every timer to the real clock,
  // so the watchdog behaves exactly as in production.
  const schedule = globalThis.setTimeout.bind(globalThis);
  const spy = vi.spyOn(globalThis, 'setTimeout');
  spy.mockImplementation(
    ((handler: () => void, ms?: number) => {
      if (ms === DRAIN_DELAY_MS) {
        order.push('delay');
      }
      return schedule(handler, ms);
    }) as Parameters<typeof spy.mockImplementation>[0],
  );

  return {
    instance,
    httpServer: {
      close: (callback: () => void) => {
        order.push('http-close');
        if (!input.stallHttpClose) {
          callback();
        }
      },
    },
    wsHealthServer: {
      close: (callback: () => void) => {
        order.push('ws-health-close');
        callback();
      },
    },
    hocuspocus: {
      flushPendingStores: () => {
        order.push('flush-stores');
      },
      closeConnections: () => {
        order.push('close-connections');
      },
      destroy: async () => {
        order.push('destroy');
        if (input.destroyFails) {
          throw new Error('destroy failed');
        }
      },
    },
    history: {
      flushAll: async () => {
        order.push('flush-history');
      },
    },
    pool: {
      end: async () => {
        order.push('pool-end');
      },
    },
    delayMs: DRAIN_DELAY_MS,
    timeoutMs: input.timeoutMs ?? SHUTDOWN_TIMEOUT_MS,
    exit: (code: number) => {
      order.push('exit');
      exits.push(code);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('closeRemainingConnections', () => {
  it('closes every remaining raw socket with 1012 and a reconnect hint', () => {
    const socketA = {close: vi.fn()};
    const socketB = {close: vi.fn()};
    const conn1 = {close: vi.fn(), webSocket: socketA};
    const conn2 = {close: vi.fn(), webSocket: socketB};
    // One raw socket can host connections to several documents; exactly
    // one real 1012 frame must reach it.
    const conn3 = {close: vi.fn(), webSocket: socketA};
    const server = {
      documents: new Map([
        ['doc-1', {connections: new Map([[conn1, null], [conn2, null]])}],
        ['doc-2', {connections: new Map([[conn3, null]])}],
      ]),
    };

    const closed = closeRemainingConnections(server);

    // Protocol-level close per connection, so library cleanup still runs
    // (Connection.close discards the code — hence the frames below).
    for (const connection of [conn1, conn2, conn3]) {
      expect(connection.close).toHaveBeenCalledWith({
        code: SHUTDOWN_CLOSE_CODE,
        reason: SHUTDOWN_CLOSE_REASON,
      });
    }
    // The real close frame — the mandated 1012 (service restart) plus the
    // reconnect hint — once per distinct raw socket.
    expect(socketA.close).toHaveBeenCalledTimes(1);
    expect(socketA.close).toHaveBeenCalledWith(1012, SHUTDOWN_CLOSE_REASON);
    expect(socketB.close).toHaveBeenCalledTimes(1);
    expect(socketB.close).toHaveBeenCalledWith(1012, SHUTDOWN_CLOSE_REASON);
    expect(closed).toBe(2);
  });
});

describe('shutdown envelope configuration', () => {
  /**
   * Runs `body` with the given env vars set, restoring the originals and
   * the module registry afterwards — the cross-validation lives at env.js
   * module scope, so it is exercised through fresh imports.
   */
  async function withEnv(
    vars: Record<string, string>,
    body: () => Promise<void>,
  ): Promise<void> {
    vi.resetModules();
    const previous = Object.fromEntries(
      Object.keys(vars).map((name) => [name, process.env[name]]),
    );
    for (const [name, value] of Object.entries(vars)) {
      process.env[name] = value;
    }
    try {
      await body();
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      vi.resetModules();
    }
  }

  it('rejects a drain delay that does not fit inside the shutdown timeout', async () => {
    await withEnv(
      {DRAIN_DELAY_MS: '90000', SHUTDOWN_TIMEOUT_MS: '80000'},
      async () => {
        // A delay past the watchdog window leaves the teardown no time:
        // the watchdog would fire the instant the delay ends, so the
        // process is killed unflushed. Boot must refuse the config.
        await expect(import('./env.js')).rejects.toThrow(
          'DRAIN_DELAY_MS must be lower than SHUTDOWN_TIMEOUT_MS',
        );
      },
    );
  });

  it('rejects a drain delay equal to the shutdown timeout', async () => {
    await withEnv(
      {DRAIN_DELAY_MS: '80000', SHUTDOWN_TIMEOUT_MS: '80000'},
      async () => {
        await expect(import('./env.js')).rejects.toThrow(
          'DRAIN_DELAY_MS must be lower than SHUTDOWN_TIMEOUT_MS',
        );
      },
    );
  });

  it('accepts a drain delay that fits inside the shutdown timeout', async () => {
    await withEnv(
      {DRAIN_DELAY_MS: '30000', SHUTDOWN_TIMEOUT_MS: '80000'},
      async () => {
        const fresh = await import('./env.js');
        expect(fresh.env.DRAIN_DELAY_MS).toBe(30000);
        expect(fresh.env.SHUTDOWN_TIMEOUT_MS).toBe(80000);
      },
    );
  });
});

describe('createShutdown', () => {
  it('drains, flushes, closes, and exits in order', async () => {
    const order: string[] = [];
    const shutdown = createShutdown(fakeDeps({order}));
    await shutdown('SIGTERM');
    expect(order).toEqual([
      'drain',
      'delay',
      'http-close',
      'ws-health-close',
      'flush-stores',
      'close-connections',
      'destroy',
      'flush-history',
      'pool-end',
      'exit',
    ]);
  });

  it('leaves the instance draining and exits 0', async () => {
    const order: string[] = [];
    const exits: number[] = [];
    const deps = fakeDeps({order, exits});

    await createShutdown(deps)('SIGTERM');

    expect(deps.instance.draining).toBe(true);
    expect(exits).toEqual([0]);
  });

  it('runs the sequence once when signalled twice', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const order: string[] = [];
    const exits: number[] = [];
    const shutdown = createShutdown(fakeDeps({order, exits}));

    const first = shutdown('SIGTERM');
    const second = shutdown('SIGINT');
    await first;
    await second;

    expect(order).toEqual([
      'drain',
      'delay',
      'http-close',
      'ws-health-close',
      'flush-stores',
      'close-connections',
      'destroy',
      'flush-history',
      'pool-end',
      'exit',
    ]);
    expect(exits).toEqual([0]);
    // The second signal re-entered the in-flight shutdown: it logged
    // nothing and restarted nothing.
    expect(log).toHaveBeenCalledWith('\nSIGTERM: shutting down…');
    expect(log).not.toHaveBeenCalledWith('\nSIGINT: shutting down…');
  });

  it('exits 1 through the watchdog when a close step stalls', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(
      () => undefined,
    );
    const order: string[] = [];
    const exits: number[] = [];
    const shutdown = createShutdown(
      fakeDeps({order, exits, timeoutMs: 20, stallHttpClose: true}),
    );

    // The sequence parks on the API close; the watchdog must end it.
    void shutdown('SIGTERM');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });

    expect(order).toEqual(['drain', 'delay', 'http-close', 'exit']);
    expect(exits).toEqual([1]);
    expect(error).toHaveBeenCalledWith(
      'SIGTERM: shutdown did not complete within 20ms — exiting',
    );
  });

  it('exits 1 when a teardown step fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(
      () => undefined,
    );
    const order: string[] = [];
    const exits: number[] = [];
    const shutdown = createShutdown(
      fakeDeps({order, exits, destroyFails: true}),
    );

    await shutdown('SIGTERM');

    expect(order).toEqual([
      'drain',
      'delay',
      'http-close',
      'ws-health-close',
      'flush-stores',
      'close-connections',
      'destroy',
      'exit',
    ]);
    expect(exits).toEqual([1]);
    expect(error).toHaveBeenCalledWith(
      'SIGTERM: shutdown step failed — exiting',
      expect.any(Error),
    );
  });
});
