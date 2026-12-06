import {afterEach, describe, expect, it, vi} from 'vitest';

import {createRedisHeartbeat} from './redis-health.js';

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
});

describe('redis heartbeat fence', () => {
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

  it('calls onUnhealthy once per transition and keeps publishing while unhealthy', async () => {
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
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    // Two more silent ticks while already unhealthy: no repeat callback, and
    // publishing must continue or recovery could never be detected.
    await vi.advanceTimersByTimeAsync(4000);
    expect(onUnhealthy).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(5);
    expect(health.isHealthy()).toBe(false);
    // Recovery, then a second silent streak: a fresh transition.
    deliver('i-1');
    expect(health.isHealthy()).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(onUnhealthy).toHaveBeenCalledTimes(2);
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
    expect(health.isHealthy()).toBe(true);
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
    expect(health.isHealthy()).toBe(true);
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
