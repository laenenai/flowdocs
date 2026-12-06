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

export function createRedisHeartbeat(input: {
  instanceId: string;
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string, handler: (payload: string) => void): Promise<void>;
  intervalMs: number;
  misses: number;
  onUnhealthy(): void;
}): RedisHealth {
  const channel = heartbeatChannel(input.instanceId);
  // Healthy until proven otherwise: the fence exists to catch a subscription
  // that goes silent, and a trip is what demotes it. Recovery is always
  // observed through a message, never through the absence of one.
  let healthy = true;
  let missed = 0;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  function onMessage(_payload: string): void {
    // stop() detaches the handler: a late delivery from a subscription the
    // caller has torn down must not resurrect the fence.
    if (stopped) {
      return;
    }
    // Any message proves the round trip; the payload is not inspected.
    missed = 0;
    healthy = true;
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
    if (healthy && missed >= input.misses) {
      healthy = false;
      try {
        input.onUnhealthy();
      } catch (error) {
        // The fence must survive a broken callback: crashing the process
        // over its own error handling would defeat the fence's purpose.
        console.error('redis heartbeat: onUnhealthy callback failed', error);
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
