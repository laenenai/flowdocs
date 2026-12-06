/**
 * Cross-instance document lifecycle notifications.
 *
 * Deleting a document (or rotating its key) is a Postgres fact, not a
 * collaboration fact: every instance holds decrypted state in its DEK
 * cache and its live rooms, and the Redis fan-out cannot be assumed to be
 * up. A committed lifecycle change therefore publishes one
 * `pg_notify('document_lifecycle', …)` on the same connection that
 * committed it, and every instance keeps one dedicated `LISTEN`
 * connection. On each event the wiring in `index.ts` clears the local DEK
 * cache and evicts the live room — a live room already holds decrypted
 * state, so clearing the cache alone would leave it serving and accepting
 * edits.
 *
 * The transport layers are deliberately split: `createDocumentEventBridge`
 * is pure event plumbing over an injected `listen` (unit-testable without
 * Postgres), while `startDocumentEventBridge` supplies the real LISTEN
 * client — a dedicated `pg` client, never a pooled one, because a parked
 * listener would consume a pool slot and PgBouncer would not pass
 * notifications through.
 */

import type {PoolClient} from 'pg';
import pg from 'pg';

import {clearDocumentKeyCache} from './crypto.js';

/** Fixed channel name from the plan; payloads are `{documentId, kind}` JSON. */
const DOCUMENT_LIFECYCLE_CHANNEL = 'document_lifecycle';

export type DocumentLifecycleEvent = {
  documentId: string;
  kind: 'deleted' | 'key-rotated';
};

/**
 * Publish a lifecycle event on the caller's client. Must run after COMMIT:
 * a subscriber must never be told about a change that rolled back.
 */
export async function publishDocumentLifecycleEvent(
  client: Pick<PoolClient, 'query'>,
  event: DocumentLifecycleEvent,
): Promise<void> {
  await client.query(
    `SELECT pg_notify('${DOCUMENT_LIFECYCLE_CHANNEL}', $1::text)`,
    [JSON.stringify(event)],
  );
}

/** Parse and validate a notification payload; null when it is not an event. */
function parseDocumentLifecycleEvent(
  payload: string,
): DocumentLifecycleEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const {documentId, kind} = parsed as {documentId?: unknown; kind?: unknown};
  if (typeof documentId !== 'string') {
    return null;
  }
  if (kind !== 'deleted' && kind !== 'key-rotated') {
    return null;
  }
  return {documentId, kind};
}

/**
 * Pure bridge between a payload-delivering `listen` transport and the
 * caller's per-event reaction. Payloads are parsed here; malformed ones
 * are skipped with a warning, and a throwing `onEvent` never takes the
 * listener down.
 */
export function createDocumentEventBridge(input: {
  listen(handler: (payload: string) => void): Promise<{stop(): Promise<void>}>;
  onEvent(event: DocumentLifecycleEvent): void;
}): {start(): Promise<void>; stop(): Promise<void>} {
  let listener: {stop(): Promise<void>} | null = null;
  let stopped = false;

  const handle = (payload: string): void => {
    // stop() makes the handler inert: a payload racing shutdown must not
    // resurrect the bridge.
    if (stopped) {
      return;
    }
    const event = parseDocumentLifecycleEvent(payload);
    if (event === null) {
      console.warn('document events: ignoring a malformed lifecycle payload');
      return;
    }
    try {
      input.onEvent(event);
    } catch (error) {
      console.error('document events: lifecycle handler failed', error);
    }
  };

  return {
    async start() {
      // Idempotent: a second start must not subscribe twice.
      if (stopped || listener !== null) {
        return;
      }
      listener = await input.listen(handle);
    },
    async stop() {
      stopped = true;
      const current = listener;
      listener = null;
      await current?.stop();
    },
  };
}

// Reconnect backoff: 1s doubling to a 30s cap per outage curve.
const RECONNECT_BACKOFF_INITIAL_MS = 1000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;

function reconnectBackoffMs(attempt: number): number {
  return Math.min(
    RECONNECT_BACKOFF_MAX_MS,
    RECONNECT_BACKOFF_INITIAL_MS * 2 ** (attempt - 1),
  );
}

/**
 * The production `listen` transport: one dedicated pg client that
 * `LISTEN`s on the lifecycle channel, reconnects with backoff after any
 * loss, and never rejects — a listener that cannot reach Postgres keeps
 * retrying in the background (the DEK TTL bounds key staleness; a listener
 * outage remains a paging alert).
 *
 * On every reconnection the whole DEK cache is cleared with a warning: any
 * number of notifications may have been missed while the subscription was
 * down, and the 60s TTL only bounds keys that are never asked for again.
 */
function createLifecycleListener(connectionString: string) {
  return async function listen(
    handler: (payload: string) => void,
  ): Promise<{stop(): Promise<void>}> {
    let stopped = false;
    let active: pg.Client | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let everConnected = false;
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    function scheduleReconnect(attempt: number): void {
      if (stopped) {
        return;
      }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void open(attempt + 1);
      }, reconnectBackoffMs(attempt));
      retryTimer.unref();
    }

    async function open(attempt: number): Promise<void> {
      if (stopped) {
        return;
      }
      const client = new pg.Client({connectionString});
      // pg emits 'error' both for failed connects and for abrupt losses;
      // the sink must be attached before connect() so neither is unhandled.
      const dropped = new Promise<void>((resolve) => {
        client.on('error', () => resolve());
        client.on('end', () => resolve());
      });
      try {
        await client.connect();
      } catch (error) {
        console.warn(
          `document events: could not open the lifecycle listener (attempt ${attempt}), retrying:`,
          error,
        );
        scheduleReconnect(attempt);
        return;
      }
      if (stopped) {
        void client.end().catch(() => undefined);
        return;
      }
      active = client;
      client.on('notification', (message) => {
        if (message.channel === DOCUMENT_LIFECYCLE_CHANNEL) {
          handler(message.payload ?? '');
        }
      });
      try {
        await client.query(`LISTEN ${DOCUMENT_LIFECYCLE_CHANNEL}`);
      } catch (error) {
        active = null;
        console.warn('document events: LISTEN failed, retrying:', error);
        void client.end().catch(() => undefined);
        scheduleReconnect(attempt);
        return;
      }
      if (stopped) {
        void client.end().catch(() => undefined);
        return;
      }
      const isReconnect = everConnected;
      everConnected = true;
      resolveReady();
      if (isReconnect) {
        clearDocumentKeyCache();
        console.warn(
          'document events: listener reconnected — it may have missed lifecycle notifications; cleared the whole document key cache',
        );
      }
      // Park here until the connection drops; a fresh curve restarts below.
      await dropped;
      active = null;
      scheduleReconnect(1);
    }

    void open(1);
    // Resolves once the channel is established — or when stop() wins the
    // race for a first connection that never happened, so the awaiting
    // bridge.start() can never hang.
    await ready;

    return {
      async stop() {
        stopped = true;
        resolveReady();
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        const client = active;
        active = null;
        if (client !== null) {
          await client.end().catch(() => undefined);
        }
      },
    };
  };
}

/**
 * Start the production listener stack for this instance. Resolves once the
 * `LISTEN` is established; the returned handle stops the bridge (and its
 * connection) on shutdown. Per-event reactions — clearing the cached DEK
 * and evicting the room — belong to the caller's `onEvent`, which has the
 * Hocuspocus handle this module deliberately does not.
 */
export async function startDocumentEventBridge(input: {
  connectionString: string;
  onEvent(event: DocumentLifecycleEvent): void;
}): Promise<{stop(): Promise<void>}> {
  const bridge = createDocumentEventBridge({
    listen: createLifecycleListener(input.connectionString),
    onEvent: input.onEvent,
  });
  await bridge.start();
  return {stop: () => bridge.stop()};
}
