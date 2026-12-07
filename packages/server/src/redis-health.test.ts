import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  createRedisHeartbeat,
  fenceCollaborationConnections,
  type FencedConnection,
} from './redis-health.js';

/**
 * Builds the injected `subscribe` for the tests: it captures the handler
 * the heartbeat registered, and `deliver` simulates Redis delivering a
 * message to that subscription.
 */
function capturingSubscribe() {
  let handler: ((payload: string) => void) | undefined;
  const subscribe = vi.fn(
    async (_channel: string, onMessage: (payload: string) => void) => {
      handler = onMessage;
    },
  );
  return {
    subscribe,
    deliver: (payload: string) => handler?.(payload),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('redis heartbeat fence', () => {
  it('starts unready until the first echo and fires onRecovered once', async () => {
    vi.useFakeTimers();
    const {subscribe, deliver} = capturingSubscribe();
    const onRecovered = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
      onRecovered,
    });
    // Fail-closed start: no echo has ever been observed, so readiness
    // must not admit the instance yet — even before any tick fires.
    expect(health.isHealthy()).toBe(false);
    health.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(health.isHealthy()).toBe(false);
    deliver('i-1');
    expect(health.isHealthy()).toBe(true);
    expect(onRecovered).toHaveBeenCalledTimes(1);
    // A second echo is not another transition.
    deliver('i-1');
    expect(onRecovered).toHaveBeenCalledTimes(1);
  });

  it('trips unhealthy after the configured number of missed heartbeats', async () => {
    vi.useFakeTimers();
    let handler: ((payload: string) => void) | undefined;
    const onUnhealthy = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe: vi.fn(async (_channel, h) => { handler = h; }),
      intervalMs: 2000,
      misses: 3,
      onUnhealthy,
    });
    health.start();
    // Prove delivery first: only then can a silent streak be a trip.
    await vi.advanceTimersByTimeAsync(2000);
    handler?.('i-1');
    expect(health.isHealthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    handler?.('i-1');
    expect(health.isHealthy()).toBe(true);
  });

  it('publishes its own id on the health channel every interval', async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async () => undefined);
    const {subscribe} = capturingSubscribe();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish,
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
    });
    health.start();
    await vi.advanceTimersByTimeAsync(4000);
    expect(subscribe).toHaveBeenCalledWith(
      'hocuspocus:health:i-1',
      expect.any(Function),
    );
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenNthCalledWith(1, 'hocuspocus:health:i-1', 'i-1');
    expect(publish).toHaveBeenNthCalledWith(2, 'hocuspocus:health:i-1', 'i-1');
  });

  it('re-fences on every silent tick while unhealthy and keeps publishing', async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async () => undefined);
    const {subscribe, deliver} = capturingSubscribe();
    const onUnhealthy = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish,
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy,
    });
    health.start();
    // Prove delivery, then go silent for the full window.
    await vi.advanceTimersByTimeAsync(2000);
    deliver('i-1');
    expect(health.isHealthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    // Two more silent ticks while unhealthy: onUnhealthy RE-FIRES each
    // time (a connection that slipped in during the window is re-fenced),
    // and publishing must continue or recovery could never be detected.
    await vi.advanceTimersByTimeAsync(4000);
    expect(onUnhealthy).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenCalledTimes(6);
    expect(health.isHealthy()).toBe(false);
    // Recovery, then a second silent streak: a fresh transition.
    deliver('i-1');
    expect(health.isHealthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(onUnhealthy).toHaveBeenCalledTimes(4);
    expect(health.isHealthy()).toBe(false);
  });

  it('resets the miss window when a message arrives between ticks', async () => {
    vi.useFakeTimers();
    const {subscribe, deliver} = capturingSubscribe();
    const onUnhealthy = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy,
    });
    health.start();
    await vi.advanceTimersByTimeAsync(4000);
    deliver('i-1');
    // Two more silent intervals since the reset: still under the threshold
    // (without the reset the cumulative count would have tripped already).
    await vi.advanceTimersByTimeAsync(4000);
    expect(health.isHealthy()).toBe(true);
    expect(onUnhealthy).not.toHaveBeenCalled();
    // The third consecutive silent interval trips.
    await vi.advanceTimersByTimeAsync(2000);
    expect(health.isHealthy()).toBe(false);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
  });

  it('clears the timer on stop before any tick', async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async () => undefined);
    const {subscribe} = capturingSubscribe();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish,
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
    });
    health.start();
    await health.stop();
    await vi.advanceTimersByTimeAsync(6000);
    expect(publish).not.toHaveBeenCalled();
    // Never proven: the fail-closed start is the last known state.
    expect(health.isHealthy()).toBe(false);
  });

  it('stops publishing after stop and ignores messages afterwards', async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async () => undefined);
    const {subscribe, deliver} = capturingSubscribe();
    const onUnhealthy = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish,
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy,
    });
    health.start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    await health.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    // A late message from the torn-down subscription must not resurrect it.
    deliver('i-1');
    expect(health.isHealthy()).toBe(false);
  });

  it('contains a rejected publish without suppressing the trip', async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const {subscribe} = capturingSubscribe();
    const onUnhealthy = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish,
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy,
    });
    health.start();
    await vi.advanceTimersByTimeAsync(4000);
    // Two failed publishes: still unproven (fail-closed), not yet tripped.
    expect(health.isHealthy()).toBe(false);
    expect(onUnhealthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(health.isHealthy()).toBe(false);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
  });

  it('contains a rejected subscribe and trips on the silent intervals', async () => {
    vi.useFakeTimers();
    const subscribe = vi.fn(async () => {
      throw new Error('SUBDOWN');
    });
    const onUnhealthy = vi.fn();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy,
    });
    health.start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
  });

  it('does not double-arm when start is called twice', async () => {
    vi.useFakeTimers();
    const publish = vi.fn(async () => undefined);
    const {subscribe} = capturingSubscribe();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish,
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
    });
    health.start();
    health.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('recycles the transport on the first trip and then only on the cadence', async () => {
    vi.useFakeTimers();
    const {subscribe, deliver} = capturingSubscribe();
    const recycleTransport = vi.fn(async () => undefined);
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
      recycleTransport,
      recycleIntervalMs: 30_000,
    });
    health.start();
    // Prove delivery, then go silent.
    await vi.advanceTimersByTimeAsync(2000);
    deliver('i-1');
    expect(health.isHealthy()).toBe(true);
    // 6s of silence: the fence trips and recycles IMMEDIATELY — the
    // transport is suspect the moment delivery is proven dead, because
    // dead-but-silent connections never error on their own.
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    expect(recycleTransport).toHaveBeenCalledTimes(1);
    // Further silent ticks inside the recycle window: no rebuild storm.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(recycleTransport).toHaveBeenCalledTimes(1);
    // 30s after the last recycle: exactly one more.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(recycleTransport).toHaveBeenCalledTimes(2);
    expect(health.isHealthy()).toBe(false);
  });

  it('never recycles a healthy transport', async () => {
    vi.useFakeTimers();
    const {subscribe, deliver} = capturingSubscribe();
    const recycleTransport = vi.fn(async () => undefined);
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
      recycleTransport,
      recycleIntervalMs: 30_000,
    });
    health.start();
    // Healthy the whole time: echoes arrive every interval.
    for (let i = 0; i < 10; i += 1) {
      await vi.advanceTimersByTimeAsync(2000);
      deliver('i-1');
    }
    expect(health.isHealthy()).toBe(true);
    expect(recycleTransport).not.toHaveBeenCalled();
  });

  it('a recycle never fakes recovery — only a fresh echo re-admits', async () => {
    vi.useFakeTimers();
    const {subscribe, deliver} = capturingSubscribe();
    const recycleTransport = vi.fn(async () => undefined);
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
      recycleTransport,
      recycleIntervalMs: 30_000,
    });
    health.start();
    await vi.advanceTimersByTimeAsync(2000);
    deliver('i-1');
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    // The recycle ran (a fresh pair connected and re-subscribed, say) —
    // but until an echo actually arrives, the fence stays down.
    expect(recycleTransport).toHaveBeenCalledTimes(1);
    expect(health.isHealthy()).toBe(false);
    deliver('i-1');
    expect(health.isHealthy()).toBe(true);
  });

  it('contains a rejected recycle and retries on the next cadence tick', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {subscribe} = capturingSubscribe();
    const recycleTransport = vi.fn(async () => {
      throw new Error('connect exploded');
    });
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: vi.fn(),
      recycleTransport,
      recycleIntervalMs: 30_000,
    });
    health.start();
    await vi.advanceTimersByTimeAsync(8000);
    expect(health.isHealthy()).toBe(false);
    expect(recycleTransport).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      'redis heartbeat: transport recycle failed',
      expect.any(Error),
    );
    // The failed recycle is contained: the fence keeps firing, and the
    // next cadence tick tries again.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(recycleTransport).toHaveBeenCalledTimes(2);
    expect(health.isHealthy()).toBe(false);
  });

  it('contains a throwing onUnhealthy callback', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {subscribe} = capturingSubscribe();
    const health = createRedisHeartbeat({
      instanceId: 'i-1',
      publish: vi.fn(async () => undefined),
      subscribe,
      intervalMs: 2000,
      misses: 3,
      onUnhealthy: () => {
        throw new Error('callback bug');
      },
    });
    health.start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(health.isHealthy()).toBe(false);
    // The timer survives the throwing callback: the next tick still runs.
    await vi.advanceTimersByTimeAsync(2000);
    expect(health.isHealthy()).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      'redis heartbeat: onUnhealthy callback failed',
      expect.any(Error),
    );
  });
});

describe('fenceCollaborationConnections', () => {
  /**
   * A server shaped like Hocuspocus: documents mapping to connections. The
   * fakes carry only what the fence touches — the protocol-level `close`
   * and the raw socket behind it.
   */
  function fencedServer<C extends FencedConnection>(
    documents: Array<[string, Array<C>]>,
  ) {
    return {
      documents: new Map(
        documents.map(([name, connections]) => [
          name,
          {connections: new Map(connections.map((c) => [c, null]))},
        ]),
      ),
    };
  }

  it('sends the close code on every distinct raw socket after the protocol close', () => {
    const socketA = {close: vi.fn()};
    const socketB = {close: vi.fn()};
    const conn1 = {close: vi.fn(), webSocket: socketA};
    const conn2 = {close: vi.fn(), webSocket: socketB};
    // One raw socket can host connections to several documents; the fence
    // must still send exactly one close frame per socket.
    const conn3 = {close: vi.fn(), webSocket: socketA};
    const server = fencedServer([
      ['doc-1', [conn1, conn2]],
      ['doc-2', [conn3]],
    ]);
    const closed = fenceCollaborationConnections(
      server,
      1013,
      'redis heartbeat missed',
    );
    // Protocol-level cleanup runs the library's close hooks with the code.
    expect(conn1.close).toHaveBeenCalledWith({
      code: 1013,
      reason: 'redis heartbeat missed',
    });
    expect(conn2.close).toHaveBeenCalledWith({
      code: 1013,
      reason: 'redis heartbeat missed',
    });
    expect(conn3.close).toHaveBeenCalledWith({
      code: 1013,
      reason: 'redis heartbeat missed',
    });
    // The real close frame goes out once per distinct socket, code first.
    expect(socketA.close).toHaveBeenCalledTimes(1);
    expect(socketA.close).toHaveBeenCalledWith(1013, 'redis heartbeat missed');
    expect(socketB.close).toHaveBeenCalledTimes(1);
    expect(socketB.close).toHaveBeenCalledWith(1013, 'redis heartbeat missed');
    expect(closed).toBe(2);
  });

  it('keeps fencing the remaining sockets when one close throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const socketA = {
      close: vi.fn(() => {
        throw new Error('socket bug');
      }),
    };
    const socketB = {close: vi.fn()};
    const bad = {
      close: vi.fn(() => {
        throw new Error('library bug');
      }),
      webSocket: socketA,
    };
    const good = {close: vi.fn(), webSocket: socketB};
    const server = fencedServer([['doc-1', [bad, good]]]);
    const closed = fenceCollaborationConnections(
      server,
      1013,
      'redis heartbeat missed',
    );
    // The bad connection did not abort the loop: the good pair is fenced,
    // the failing socket is still attempted, and nothing is silent.
    expect(good.close).toHaveBeenCalledWith({
      code: 1013,
      reason: 'redis heartbeat missed',
    });
    expect(socketA.close).toHaveBeenCalledTimes(1);
    expect(socketB.close).toHaveBeenCalledWith(1013, 'redis heartbeat missed');
    expect(closed).toBe(1);
    expect(console.error).toHaveBeenCalledTimes(2);
  });
});
