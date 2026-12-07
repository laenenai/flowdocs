import {describe, expect, it, vi} from 'vitest';

import {
  createHeartbeatTransport,
  type HeartbeatRedisClient,
} from './redis-heartbeat-transport.js';

/**
 * A structurally compatible fake ioredis client: an emitter for the
 * `message` events, spies for the transport's calls, and a factory the
 * tests can use to hand out (and track) successive client generations.
 */
function fakeClient() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const client = {
    publish: vi.fn(async () => 1),
    subscribe: vi.fn(async () => 'OK'),
    disconnect: vi.fn(),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(listener);
      listeners.set(event, existing);
    }),
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of listeners.get(event) ?? []) {
        listener(...args);
      }
    },
  };
  return client as unknown as HeartbeatRedisClient & {
    publish: ReturnType<typeof vi.fn>;
    subscribe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    emit(event: string, ...args: unknown[]): void;
  };
}

function fakeFactory() {
  const clients: Array<ReturnType<typeof fakeClient>> = [];
  const connectClient = vi.fn(() => {
    const client = fakeClient();
    clients.push(client);
    return client;
  });
  return {connectClient, clients};
}

describe('redis heartbeat transport', () => {
  it('routes publishes through the current publisher', async () => {
    const {connectClient, clients} = fakeFactory();
    const transport = createHeartbeatTransport({
      connectClient,
      onReconnect: () => {},
    });

    await transport.publish('chan', 'payload-1');
    expect(clients[0].publish).toHaveBeenCalledWith('chan', 'payload-1');
  });

  it('delivers only matching-channel messages to the registered handler', async () => {
    const {connectClient, clients} = fakeFactory();
    const transport = createHeartbeatTransport({
      connectClient,
      onReconnect: () => {},
    });
    const handler = vi.fn();
    await transport.subscribe('hocuspocus:health:i-1', handler);

    // The subscriber is the SECOND client of the initial pair.
    clients[1].emit('message', 'hocuspocus:health:i-1', 'i-1');
    expect(handler).toHaveBeenCalledWith('i-1');
    // A different channel never reaches the heartbeat.
    clients[1].emit('message', 'hocuspocus:document:doc-1', 'noise');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('recycles into a fresh pair and keeps the subscription routed', async () => {
    const {connectClient, clients} = fakeFactory();
    const transport = createHeartbeatTransport({
      connectClient,
      onReconnect: () => {},
    });
    const handler = vi.fn();
    await transport.subscribe('hocuspocus:health:i-1', handler);

    await transport.recycle();

    // A fresh pair was built: two more clients exist.
    expect(connectClient).toHaveBeenCalledTimes(4);
    // The channel re-subscribed on the new subscriber (client index 3).
    expect(clients[3].subscribe).toHaveBeenCalledWith(
      'hocuspocus:health:i-1',
    );
    // The old pair was force-closed (never quit — a quit waits on a
    // reply a dead connection can never give).
    expect(clients[0].disconnect).toHaveBeenCalled();
    expect(clients[1].disconnect).toHaveBeenCalled();
    expect(clients[2].disconnect).not.toHaveBeenCalled();
    expect(clients[3].disconnect).not.toHaveBeenCalled();

    // Echoes on the NEW subscriber reach the SAME handler registration —
    // the core never re-subscribes after a recycle.
    clients[3].emit('message', 'hocuspocus:health:i-1', 'fresh echo');
    expect(handler).toHaveBeenCalledWith('fresh echo');
    // And the old subscriber is dead to the world even if it somehow
    // delivers (a late message from a closing client).
    clients[1].emit('message', 'hocuspocus:health:i-1', 'stale echo');
    expect(handler).toHaveBeenCalledTimes(1);

    // Publishes now route through the new publisher.
    await transport.publish('hocuspocus:health:i-1', 'beat');
    expect(clients[0].publish).not.toHaveBeenCalled();
    expect(clients[2].publish).toHaveBeenCalledWith(
      'hocuspocus:health:i-1',
      'beat',
    );
  });

  it('wires the reconnect metric for every client, including recycled ones', () => {
    const {connectClient, clients} = fakeFactory();
    const onReconnect = vi.fn();
    const transport = createHeartbeatTransport({connectClient, onReconnect});

    clients[0].emit('reconnecting');
    expect(onReconnect).toHaveBeenCalledWith('heartbeat-publisher');
    clients[1].emit('reconnecting');
    expect(onReconnect).toHaveBeenCalledWith('heartbeat-subscriber');

    return transport.recycle().then(() => {
      clients[2].emit('reconnecting');
      expect(onReconnect).toHaveBeenLastCalledWith('heartbeat-publisher');
      clients[3].emit('reconnecting');
      expect(onReconnect).toHaveBeenLastCalledWith('heartbeat-subscriber');
    });
  });

  it('keeps the old pair serving when a recycle constructs a broken client', async () => {
    let broken = false;
    const {connectClient, clients} = fakeFactory();
    const connectOrBreak = vi.fn(() => {
      if (broken) {
        throw new Error('connect exploded');
      }
      return connectClient();
    });
    const transport = createHeartbeatTransport({
      connectClient: connectOrBreak,
      onReconnect: () => {},
    });
    await transport.subscribe('chan', () => {});

    broken = true;
    await expect(transport.recycle()).rejects.toThrow('connect exploded');
    broken = false;

    // The old pair is untouched and still routed.
    clients[1].emit('message', 'chan', 'still here');
    await transport.publish('chan', 'beat');
    expect(clients[0].publish).toHaveBeenCalledWith('chan', 'beat');
    expect(clients[0].disconnect).not.toHaveBeenCalled();
  });

  it('disconnects both fresh clients when the new subscriber cannot re-subscribe', async () => {
    // The leak this pins (remediation of the transport-recycle review
    // finding): a recycle that fails AFTER construction — the new
    // subscriber's re-SUBSCRIBE rejecting, not the client construction —
    // left the fresh pair neither current nor disconnected. close()
    // only ever reaches the CURRENT pair, so every failed recycle
    // orphaned a reconnecting pub/sub pair that retried forever.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {connectClient, clients} = fakeFactory();
    const connect = vi.fn(() => {
      const client = connectClient();
      // The 4th constructed client is the fresh pair's SUBSCRIBER.
      if (clients.length === 4) {
        client.subscribe.mockRejectedValue(new Error('SUBSCRIBE down'));
      }
      return client;
    });
    const transport = createHeartbeatTransport({
      connectClient: connect,
      onReconnect: () => {},
    });
    const handler = vi.fn();
    await transport.subscribe('chan', handler);

    await expect(transport.recycle()).rejects.toThrow('SUBSCRIBE down');

    // BOTH fresh clients were force-closed by the failed recycle.
    expect(clients[2].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[3].disconnect).toHaveBeenCalledTimes(1);
    // The OLD pair is still current, untouched, and routed.
    expect(clients[0].disconnect).not.toHaveBeenCalled();
    expect(clients[1].disconnect).not.toHaveBeenCalled();
    clients[1].emit('message', 'chan', 'still routed');
    expect(handler).toHaveBeenCalledWith('still routed');
    await transport.publish('chan', 'beat');
    expect(clients[0].publish).toHaveBeenCalledWith('chan', 'beat');

    // close() still closes only the CURRENT pair: the fresh pair was
    // already closed by the failed recycle, never again by close().
    transport.close();
    expect(clients[0].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[1].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[2].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[3].disconnect).toHaveBeenCalledTimes(1);
    expect(connectClient).toHaveBeenCalledTimes(4);
  });

  it('disconnects the fresh publisher when the fresh subscriber cannot even be constructed', async () => {
    // The same leak one step earlier: if the SECOND construction fails,
    // the FIRST fresh client was already armed — it must be closed too,
    // not orphaned half-built.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const {connectClient, clients} = fakeFactory();
    let freshCount = 0;
    const connect = vi.fn(() => {
      freshCount += 1;
      if (freshCount === 4) {
        throw new Error('second construction exploded');
      }
      return connectClient();
    });
    const transport = createHeartbeatTransport({
      connectClient: connect,
      onReconnect: () => {},
    });
    await transport.subscribe('chan', () => {});

    await expect(transport.recycle()).rejects.toThrow(
      'second construction exploded',
    );

    // The one fresh client that WAS constructed is closed; the current
    // pair is untouched and close() still reaches only it.
    expect(clients[2].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[0].disconnect).not.toHaveBeenCalled();
    transport.close();
    expect(clients[0].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[1].disconnect).toHaveBeenCalledTimes(1);
    expect(clients[2].disconnect).toHaveBeenCalledTimes(1);
  });

  it('closes both clients and ignores later subscribe/recycle calls', async () => {
    const {connectClient, clients} = fakeFactory();
    const transport = createHeartbeatTransport({
      connectClient,
      onReconnect: () => {},
    });
    transport.close();

    expect(clients[0].disconnect).toHaveBeenCalled();
    expect(clients[1].disconnect).toHaveBeenCalled();
    // Close is terminal: no new pair, no re-subscribe.
    const before = connectClient.mock.calls.length;
    await transport.subscribe('chan', () => {});
    await transport.recycle();
    expect(connectClient).toHaveBeenCalledTimes(before);
  });

  it('swallows close errors on individual clients', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const boom = {publish: vi.fn(), subscribe: vi.fn(), on: vi.fn(), disconnect: vi.fn(() => {
      throw new Error('already gone');
    })};
    const transport = createHeartbeatTransport({
      connectClient: () => boom as unknown as HeartbeatRedisClient,
      onReconnect: () => {},
    });
    expect(() => transport.close()).not.toThrow();
    expect(console.error).toHaveBeenCalledWith(
      'redis heartbeat transport: close failed',
      expect.any(Error),
    );
  });
});
