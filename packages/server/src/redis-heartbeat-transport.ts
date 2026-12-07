/**
 * Transport manager for the Redis heartbeat fence — the dedicated
 * publisher/subscriber pair that proves delivery by echoing the
 * instance's own heartbeat.
 *
 * The pair is managed as a RECYCLABLE unit. A network partition can
 * leave the underlying TCP connections established-but-unusable: a
 * silently blackholed path, or an IP reassignment (container move,
 * DHCP renewal) that invalidates the sockets' source address. Such
 * connections never error on their own — the publisher's writes buffer
 * "successfully" into the dead socket and the subscriber sits silent —
 * so without intervention the fence can detect the outage but never
 * recover from it until the kernel's retransmit budget gives up (or
 * the process restarts).
 *
 * While the fence is unhealthy, the heartbeat recycles this transport
 * on a bounded cadence: a fresh pair re-resolves DNS, binds the
 * instance's current address, and re-subscribes the control channel,
 * so recovery depends only on the network being back — not on the
 * client library noticing that the old connections are dead.
 *
 * A recycle that fails at any point after constructing a fresh client
 * (the second construction, the attach, the re-SUBSCRIBE) force-closes
 * every fresh client it managed to build before the failure surfaces:
 * they are neither current (the swap never happened) nor reachable by
 * close() (which only ever touches the CURRENT pair), so leaving them
 * open would leak a reconnecting pair per failed recycle.
 */

/**
 * The structural slice of an ioredis client the transport touches.
 * Structural (not the class) so unit tests can drive the manager with
 * fakes and production passes real `Redis` instances.
 */
export type HeartbeatRedisClient = {
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string): Promise<unknown>;
  /** Forced close: stops the reconnect loop, never waits on a reply. */
  disconnect(): unknown;
  on(event: 'reconnecting', listener: () => void): unknown;
  on(
    event: 'message',
    listener: (channel: string, payload: string) => void,
  ): unknown;
};

export type HeartbeatTransport = {
  publish(channel: string, payload: string): Promise<unknown>;
  subscribe(channel: string, onMessage: (payload: string) => void): Promise<void>;
  /** Replaces the pair with a fresh one and re-subscribes the channel. */
  recycle(): Promise<void>;
  close(): void;
};

export function createHeartbeatTransport(input: {
  connectClient(): HeartbeatRedisClient;
  /** Wired per client, so recycled clients keep the metric honest. */
  onReconnect(role: 'heartbeat-publisher' | 'heartbeat-subscriber'): void;
}): HeartbeatTransport {
  let publisher = input.connectClient();
  let subscriber = input.connectClient();
  let subscribedChannel: string | undefined;
  let messageHandler: ((payload: string) => void) | undefined;
  let recycling = false;
  let closed = false;

  const attach = (
    client: HeartbeatRedisClient,
    role: 'heartbeat-publisher' | 'heartbeat-subscriber',
  ): void => {
    client.on('reconnecting', () => input.onReconnect(role));
    // One router per client; the registration (channel + handler) lives
    // on the manager, so a recycled subscriber routes to the same
    // heartbeat without the core re-subscribing. Only the CURRENT
    // subscriber routes: a recycled-out client can never deliver, even
    // if it somehow still has a live stream.
    client.on('message', (received, payload) => {
      if (
        !closed &&
        client === subscriber &&
        subscribedChannel !== undefined &&
        received === subscribedChannel
      ) {
        messageHandler?.(payload);
      }
    });
  };

  attach(publisher, 'heartbeat-publisher');
  attach(subscriber, 'heartbeat-subscriber');

  return {
    publish(channel, payload) {
      return publisher.publish(channel, payload);
    },
    async subscribe(channel, onMessage) {
      if (closed) {
        return;
      }
      subscribedChannel = channel;
      messageHandler = onMessage;
      await subscriber.subscribe(channel);
    },
    async recycle() {
      if (closed || recycling) {
        return;
      }
      recycling = true;
      try {
        // Build and arm the fresh pair FIRST: if anything fails below,
        // the old pair keeps serving and the next recycle retries. The
        // fresh pair is tracked as it is constructed so a failure at ANY
        // point — the second construction, the attach, the re-SUBSCRIBE —
        // disconnects every fresh client that exists before the failure
        // surfaces: they are neither current (the swap never happened)
        // nor reachable by close() (which only ever touches the CURRENT
        // pair), so leaving them open would leak a reconnecting pair per
        // failed recycle.
        const fresh: Array<
          [HeartbeatRedisClient, 'heartbeat-publisher' | 'heartbeat-subscriber']
        > = [];
        try {
          const nextPublisher = input.connectClient();
          fresh.push([nextPublisher, 'heartbeat-publisher']);
          const nextSubscriber = input.connectClient();
          fresh.push([nextSubscriber, 'heartbeat-subscriber']);
          attach(nextPublisher, 'heartbeat-publisher');
          attach(nextSubscriber, 'heartbeat-subscriber');
          if (subscribedChannel !== undefined) {
            // Queued offline while disconnected: the subscribe lands with
            // the connection, so the channel is live the moment the fresh
            // client connects.
            await nextSubscriber.subscribe(subscribedChannel);
          }
        } catch (error) {
          for (const [client, role] of fresh) {
            try {
              client.disconnect();
            } catch (closeError) {
              console.error(
                `redis heartbeat transport: closing the fresh ${role} after a rejected recycle failed`,
                closeError,
              );
            }
          }
          throw error;
        }
        const oldPublisher = publisher;
        const oldSubscriber = subscriber;
        publisher = fresh[0][0];
        subscriber = fresh[1][0];
        // Old pair last: never leave the fence without a transport, and
        // never let a dead client's close failure surface as recycle
        // failure (the replacement is already armed).
        for (const [client, role] of [
          [oldPublisher, 'heartbeat-publisher'],
          [oldSubscriber, 'heartbeat-subscriber'],
        ] as const) {
          try {
            client.disconnect();
          } catch (error) {
            console.error(
              `redis heartbeat transport: closing the old ${role} failed during recycle`,
              error,
            );
          }
        }
      } finally {
        recycling = false;
      }
    },
    close() {
      closed = true;
      for (const client of [publisher, subscriber]) {
        try {
          client.disconnect();
        } catch (error) {
          console.error(
            'redis heartbeat transport: close failed',
            error,
          );
        }
      }
    },
  };
}
