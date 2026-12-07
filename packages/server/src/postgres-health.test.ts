// Unit coverage for the Postgres health monitor (review C2). The probe is
// injected, so these tests pin the fence semantics — fail-closed startup,
// the misses/recoveries thresholds, per-tick re-fencing while unhealthy,
// and the bounded stop — without a database. The production probe (a
// dedicated, timeout-bounded pg client) is exercised end to end by the
// chaos harness's postgres-failover mode against the real Patroni stack.

import {afterEach, describe, expect, it, vi} from 'vitest';

import {createPostgresHealthMonitor} from './postgres-health.js';

/** Fresh monitor inputs per test (call counts must not leak between tests). */
function inputs(overrides: Record<string, unknown> = {}) {
  return {
    connectionString: 'postgres://unused:unused@127.0.0.1:1/unused',
    intervalMs: 2_000,
    misses: 2,
    recoveries: 1,
    probeTimeoutMs: 2_000,
    onUnhealthy: vi.fn(),
    onRecovered: vi.fn(),
    ...overrides,
  };
}

/** A probe the test scripts resolve/reject on demand. */
function scriptedProbe() {
  const queue: Array<'ok' | 'fail'> = [];
  const probe = vi.fn(async () => {
    const next = queue.shift() ?? 'ok';
    if (next === 'fail') {
      throw new Error('connection refused');
    }
  });
  return {probe, queue};
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('postgres health monitor', () => {
  it('starts unhealthy until the first successful probe', async () => {
    vi.useFakeTimers();
    const {probe} = scriptedProbe();
    const input = inputs({probeOnce: probe});
    const health = createPostgresHealthMonitor(input);
    expect(health.isHealthy()).toBe(false);
    health.start();
    await vi.advanceTimersByTimeAsync(0);
    // The immediate boot probe succeeded: fail-closed startup ends the
    // moment Postgres is actually proven, not a fixed delay later.
    expect(health.isHealthy()).toBe(true);
    expect(input.onRecovered).toHaveBeenCalledTimes(1);
    await health.stop();
  });

  it('stays unhealthy while every probe fails at boot and re-fences per failed tick', async () => {
    vi.useFakeTimers();
    const fail = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const input = inputs({probeOnce: fail});
    const health = createPostgresHealthMonitor(input);
    health.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(health.isHealthy()).toBe(false);
    expect(input.onRecovered).not.toHaveBeenCalled();
    // The fence fires on every failed probe at/after the threshold, so a
    // connection that slipped in during the outage window is re-fenced.
    expect(input.onUnhealthy.mock.calls.length).toBeGreaterThanOrEqual(2);
    await health.stop();
  });

  it('fences after the configured consecutive failures and recovers after a success', async () => {
    vi.useFakeTimers();
    const {probe, queue} = scriptedProbe();
    const input = inputs({probeOnce: probe});
    const health = createPostgresHealthMonitor(input);
    health.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(health.isHealthy()).toBe(true);

    queue.push('fail', 'fail');
    await vi.advanceTimersByTimeAsync(2_000);
    // One failure is not an outage: no fence yet.
    expect(health.isHealthy()).toBe(true);
    expect(input.onUnhealthy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    // Two consecutive failures trip the fence.
    expect(health.isHealthy()).toBe(false);
    expect(input.onUnhealthy).toHaveBeenCalledTimes(1);
    expect(health.lastError()).toContain('connection refused');

    // A single success (recoveries: 1) re-admits.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(health.isHealthy()).toBe(true);
    expect(input.onRecovered).toHaveBeenCalledTimes(2); // boot + recovery
    await health.stop();
  });

  it('requires the configured consecutive successes before re-admitting', async () => {
    vi.useFakeTimers();
    const {probe, queue} = scriptedProbe();
    const input = inputs({probeOnce: probe, recoveries: 2});
    const health = createPostgresHealthMonitor(input);
    health.start();
    await vi.advanceTimersByTimeAsync(0);
    queue.push('fail', 'fail', 'ok');
    await vi.advanceTimersByTimeAsync(6_000);
    // One success after the outage is not enough at recoveries: 2.
    expect(health.isHealthy()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(health.isHealthy()).toBe(true);
    await health.stop();
  });

  it('does not let a flapping connection re-admit early', async () => {
    vi.useFakeTimers();
    const {probe, queue} = scriptedProbe();
    const input = inputs({probeOnce: probe, recoveries: 2});
    const health = createPostgresHealthMonitor(input);
    health.start();
    // recoveries: 2 — even the boot needs two consecutive successes.
    queue.push('ok');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(health.isHealthy()).toBe(true);
    expect(input.onRecovered).toHaveBeenCalledTimes(1);
    // Outage (fence trips), then flapping single successes, then two
    // consecutive successes.
    queue.push('fail', 'fail', 'ok', 'fail', 'ok', 'ok');
    await vi.advanceTimersByTimeAsync(12_000);
    // The single successes after failures could not re-admit; only the
    // final CONSECUTIVE pair did.
    expect(health.isHealthy()).toBe(true);
    expect(input.onRecovered).toHaveBeenCalledTimes(2); // boot + recovery
    expect(input.onUnhealthy).toHaveBeenCalledTimes(1);
    await health.stop();
  });

  it('stops probing after stop and keeps the last known state', async () => {
    vi.useFakeTimers();
    const {probe} = scriptedProbe();
    const health = createPostgresHealthMonitor(inputs({probeOnce: probe}));
    health.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(1);
    await health.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(health.isHealthy()).toBe(true);
  });

  it('contains a throwing onUnhealthy callback without stopping the loop', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fail = vi.fn(async () => {
      throw new Error('timeout');
    });
    const health = createPostgresHealthMonitor(
      inputs({
        probeOnce: fail,
        onUnhealthy: () => {
          throw new Error('callback bug');
        },
      }),
    );
    health.start();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(health.isHealthy()).toBe(false);
    // The next tick still ran: the throwing callback did not kill the loop.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(console.error).toHaveBeenCalledWith(
      'postgres health: onUnhealthy callback failed',
      expect.any(Error),
    );
    await health.stop();
  });
});
