// Document lifecycle notifications: a delete or key rotation committed on
// one instance must invalidate the DEK cache and evict the live room on
// every instance. Postgres LISTEN/NOTIFY carries the event — deletion is a
// Postgres fact, not a collaboration fact, so the fan-out must not depend
// on Redis. The bridge itself stays transport-agnostic; the pg LISTEN
// client (with reconnect) is exercised through a mocked `pg` module.

import type {PoolClient} from 'pg';
import {EventEmitter} from 'node:events';
import {afterEach, describe, expect, it, vi} from 'vitest';

import * as crypto from './crypto.js';
import {
  createDocumentEventBridge,
  publishDocumentLifecycleEvent,
  startDocumentEventBridge,
  type DocumentLifecycleEvent,
} from './document-events.js';

const pgMock = vi.hoisted(() => {
  class FakePgClient {
    /** Every constructed client, in order. */
    static instances: FakePgClient[] = [];
    /** Consumed per construction: how this client's connect() behaves. */
    static script: Array<{connect: 'ok' | 'fail'}> = [];

    static reset(script: Array<{connect: 'ok' | 'fail'}>): void {
      FakePgClient.instances = [];
      FakePgClient.script = script;
    }

    readonly config: unknown;
    listeners = new Map<string, Array<(argument?: unknown) => void>>();
    queries: string[] = [];
    ended = false;

    constructor(config: unknown) {
      this.config = config;
      FakePgClient.instances.push(this);
    }

    on(event: string, listener: (argument?: unknown) => void): this {
      const existing = this.listeners.get(event) ?? [];
      existing.push(listener);
      this.listeners.set(event, existing);
      return this;
    }

    async connect(): Promise<void> {
      const step =
        FakePgClient.script[FakePgClient.instances.length - 1] ??
        {connect: 'ok'};
      if (step.connect === 'fail') {
        throw new Error('connect refused');
      }
    }

    async query(sql: string): Promise<{rows: unknown[]}> {
      this.queries.push(sql);
      return {rows: []};
    }

    async end(): Promise<void> {
      this.ended = true;
      this.emit('end');
    }

    emit(event: string, argument?: unknown): void {
      for (const listener of [...(this.listeners.get(event) ?? [])]) {
        listener(argument);
      }
    }

    /** Simulate an abrupt connection loss. */
    drop(): void {
      this.emit('error', new Error('connection reset'));
      this.emit('end');
    }

    notify(channel: string, payload: string): void {
      for (const listener of [...(this.listeners.get('notification') ?? [])]) {
        listener({channel, payload, processId: 1});
      }
    }
  }

  return {FakePgClient};
});

vi.mock('pg', () => ({
  default: {
    Client: pgMock.FakePgClient,
    // db-pool.js constructs a Pool at import time; it is never used
    // here. The real pg.Pool is an EventEmitter (db-pool.ts attaches its
    // idle-client error handler on it at import time), so the fake must
    // be one too.
    Pool: class extends EventEmitter {},
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  pgMock.FakePgClient.reset([]);
});

describe('document event bridge', () => {
  it('clears the key cache and closes the room on a delete event', async () => {
    const closeConnections = vi.fn();
    const clear = vi.spyOn(crypto, 'clearDocumentKeyCache');
    const bridge = createDocumentEventBridge({
      listen: async (handler) => {
        handler('{"documentId":"doc-1","kind":"deleted"}');
        return {stop: async () => undefined};
      },
      onEvent: (event) => {
        clear(event.documentId);
        closeConnections(event.documentId);
      },
    });
    await bridge.start();
    expect(clear).toHaveBeenCalledWith('doc-1');
    expect(closeConnections).toHaveBeenCalledWith('doc-1');
    await bridge.stop();
  });

  it('parses both event kinds and skips malformed payloads', async () => {
    const events: DocumentLifecycleEvent[] = [];
    const stop = vi.fn(async () => undefined);
    const bridge = createDocumentEventBridge({
      listen: async (handler) => {
        handler('{"documentId":"doc-1","kind":"deleted"}');
        handler('{"documentId":"doc-2","kind":"key-rotated"}');
        handler('not json');
        handler('{"documentId":"doc-3","kind":"unknown"}');
        handler('{"kind":"deleted"}');
        handler('');
        return {stop};
      },
      onEvent: (event) => {
        events.push(event);
      },
    });
    await bridge.start();
    expect(events).toEqual([
      {documentId: 'doc-1', kind: 'deleted'},
      {documentId: 'doc-2', kind: 'key-rotated'},
    ]);
    await bridge.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('keeps delivering events when the onEvent handler throws', async () => {
    const delivered: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bridge = createDocumentEventBridge({
      listen: async (handler) => {
        handler('{"documentId":"doc-1","kind":"deleted"}');
        handler('{"documentId":"doc-2","kind":"deleted"}');
        return {stop: async () => undefined};
      },
      onEvent: (event) => {
        if (event.documentId === 'doc-1') {
          throw new Error('handler broke');
        }
        delivered.push(event.documentId);
      },
    });
    await bridge.start();
    expect(delivered).toEqual(['doc-2']);
    expect(error).toHaveBeenCalledWith(
      'document events: lifecycle handler failed',
      expect.any(Error),
    );
    await bridge.stop();
  });

  it('stops listening once and ignores payloads after stop', async () => {
    const events: DocumentLifecycleEvent[] = [];
    let deliver: ((payload: string) => void) | undefined;
    const stop = vi.fn(async () => undefined);
    const bridge = createDocumentEventBridge({
      listen: async (handler) => {
        deliver = handler;
        return {stop};
      },
      onEvent: (event) => {
        events.push(event);
      },
    });
    await bridge.start();
    // A second start must not subscribe twice.
    await bridge.start();
    expect(stop).toHaveBeenCalledTimes(0);
    deliver?.('{"documentId":"doc-1","kind":"deleted"}');
    expect(events).toEqual([{documentId: 'doc-1', kind: 'deleted'}]);
    await bridge.stop();
    await bridge.stop();
    expect(stop).toHaveBeenCalledTimes(1);
    // A payload racing shutdown must not resurrect the bridge.
    deliver?.('{"documentId":"doc-2","kind":"deleted"}');
    expect(events).toEqual([{documentId: 'doc-1', kind: 'deleted'}]);
  });
});

describe('publishDocumentLifecycleEvent', () => {
  it('notifies the document_lifecycle channel with the JSON payload', async () => {
    const calls: Array<[string, unknown[]?]> = [];
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push([sql, params]);
        return {rows: []};
      },
    };
    await publishDocumentLifecycleEvent(
      client as Pick<PoolClient, 'query'>,
      {documentId: 'doc-1', kind: 'deleted'},
    );
    expect(calls).toEqual([
      [
        "SELECT pg_notify('document_lifecycle', $1::text)",
        ['{"documentId":"doc-1","kind":"deleted"}'],
      ],
    ]);
  });
});

describe('startDocumentEventBridge', () => {
  it('LISTENs on a dedicated client and forwards parsed notifications', async () => {
    pgMock.FakePgClient.reset([{connect: 'ok'}]);
    const events: DocumentLifecycleEvent[] = [];
    const bridge = await startDocumentEventBridge({
      connectionString: 'postgres://listener-test',
      onEvent: (event) => {
        events.push(event);
      },
    });
    const client = pgMock.FakePgClient.instances[0]!;
    expect(client.config).toEqual({connectionString: 'postgres://listener-test'});
    expect(client.queries).toEqual(['LISTEN document_lifecycle']);
    // Notifications on other channels are not document lifecycle events.
    client.notify('other_channel', '{"documentId":"doc-x","kind":"deleted"}');
    client.notify(
      'document_lifecycle',
      '{"documentId":"doc-1","kind":"deleted"}',
    );
    expect(events).toEqual([{documentId: 'doc-1', kind: 'deleted'}]);
    await bridge.stop();
    expect(client.ended).toBe(true);
  });

  it('reconnects with backoff after a drop, clears the whole DEK cache, warns, and evicts every loaded room', async () => {
    vi.useFakeTimers();
    const clear = vi.spyOn(crypto, 'clearDocumentKeyCache');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pgMock.FakePgClient.reset([{connect: 'ok'}, {connect: 'ok'}]);
    const events: DocumentLifecycleEvent[] = [];
    const onReconnect = vi.fn();
    const states: boolean[] = [];
    const bridge = await startDocumentEventBridge({
      connectionString: 'postgres://listener-test',
      onEvent: (event) => {
        events.push(event);
      },
      onReconnect,
      onStateChange: (up) => {
        states.push(up);
      },
    });
    // The first connection is not a reconnect: no cache clear, no warning,
    // and the reconnect hook stays quiet.
    expect(clear).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(onReconnect).not.toHaveBeenCalled();
    expect(states).toEqual([true]);

    pgMock.FakePgClient.instances[0]!.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(pgMock.FakePgClient.instances).toHaveLength(2);
    const replacement = pgMock.FakePgClient.instances[1]!;
    expect(replacement.queries).toEqual(['LISTEN document_lifecycle']);
    // Whole-cache clear: the call has no document id argument.
    expect(clear.mock.calls.at(-1)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('may have missed'),
    );
    // The room-eviction hook fired: a reconnect means any number of
    // notifications were missed, so every loaded room is stale — clearing
    // the DEK cache alone is not enough.
    expect(onReconnect).toHaveBeenCalledTimes(1);
    // The listener's health signal: up at first LISTEN, down at the drop,
    // up again at the re-established LISTEN.
    expect(states).toEqual([true, false, true]);

    replacement.notify(
      'document_lifecycle',
      '{"documentId":"doc-2","kind":"key-rotated"}',
    );
    expect(events).toEqual([{documentId: 'doc-2', kind: 'key-rotated'}]);
    await bridge.stop();
    expect(replacement.ended).toBe(true);
  });

  it('reports the listener down while it cannot reconnect', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pgMock.FakePgClient.reset([{connect: 'ok'}, {connect: 'fail'}]);
    const states: boolean[] = [];
    const bridge = await startDocumentEventBridge({
      connectionString: 'postgres://listener-test',
      onEvent: () => undefined,
      onStateChange: (up) => {
        states.push(up);
      },
    });
    expect(states).toEqual([true]);
    pgMock.FakePgClient.instances[0]!.drop();
    await vi.advanceTimersByTimeAsync(1000);
    // The failed reconnect attempt keeps the listener down — the metric
    // must not flap up on a connection that never LISTENed.
    expect(states).toEqual([true, false]);
    await bridge.stop();
  });

  it('retries the initial connection with backoff until it connects', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pgMock.FakePgClient.reset([
      {connect: 'fail'},
      {connect: 'fail'},
      {connect: 'ok'},
    ]);
    const pending = startDocumentEventBridge({
      connectionString: 'postgres://listener-test',
      onEvent: () => undefined,
    });
    expect(pgMock.FakePgClient.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(pgMock.FakePgClient.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    const bridge = await pending;
    expect(pgMock.FakePgClient.instances).toHaveLength(3);
    expect(pgMock.FakePgClient.instances[2]!.queries).toEqual([
      'LISTEN document_lifecycle',
    ]);
    expect(warn).toHaveBeenCalledTimes(2);
    await bridge.stop();
  });

  it('does not reconnect after stop', async () => {
    vi.useFakeTimers();
    pgMock.FakePgClient.reset([{connect: 'ok'}]);
    const bridge = await startDocumentEventBridge({
      connectionString: 'postgres://listener-test',
      onEvent: () => undefined,
    });
    const first = pgMock.FakePgClient.instances[0]!;
    await bridge.stop();
    expect(first.ended).toBe(true);
    // A late drop (or the end() close frame) must not schedule a reconnect.
    first.drop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pgMock.FakePgClient.instances).toHaveLength(1);
  });
});
