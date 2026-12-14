/**
 * Identifier-only comment change events.
 *
 * Comments are Postgres facts served by the comments API, so their change
 * signal travels over Postgres `NOTIFY` on a dedicated channel: every
 * committed mutation publishes one event, a dedicated `LISTEN`
 * connection fans the channel out to per-document subscribers, and
 * later tasks carry it to browsers over an authenticated SSE stream.
 * The payload carries identifiers and a timestamp only — never comment
 * bodies, authors, or geometry, because the stream replays this JSON
 * verbatim to every viewer that can read the document. Bodies stay
 * behind the comments API.
 *
 * The publish itself is one parameterized statement, `pg_notify($1, $2)`,
 * so no caller-controlled value is ever interpolated into the SQL text.
 */

import pg from 'pg';

import {pool} from './db-pool.js';

/** Fixed channel name; payloads are identifier-only `CommentEvent` JSON. */
export const COMMENT_EVENT_CHANNEL = 'flowdoc_comments';

export type CommentEventKind = 'created' | 'updated' | 'deleted';

export type CommentEvent = {
  documentId: string;
  threadId: string;
  kind: CommentEventKind;
  /** ISO timestamp of the change the event describes. */
  at: string;
  /** Reserved for the annotation viewer; never a comment body. */
  annotationId?: string;
};

/**
 * Anything that can run the notify: the shared pool, or the checked-out
 * client the mutation itself used.
 */
export type CommentEventClient = {
  query: (text: string, values?: unknown[]) => Promise<unknown>;
};

/**
 * Publish one comment change event. Mutations must call this only after
 * their change is durable (a committed statement or transaction): a
 * listener refetches on the event, so it must never be told about a
 * change that rolled back.
 */
export async function notifyCommentChanged(
  event: CommentEvent,
  client?: CommentEventClient,
): Promise<void> {
  await (client ?? pool).query('SELECT pg_notify($1, $2)', [
    COMMENT_EVENT_CHANNEL,
    JSON.stringify(event),
  ]);
}

export type CommentEventHandler = (event: CommentEvent) => void;

/**
 * A source of comment change events: the Postgres listener in
 * production, an in-memory double in tests and single-process
 * deployments. Subscribers see only the events of the document they
 * subscribed to, and the returned function unsubscribes them.
 */
export interface CommentEventSource {
  subscribe(documentId: string, listener: CommentEventHandler): () => void;
}

/** A source that never fires; used by tests and API-only embeddings. */
export const NO_COMMENT_EVENTS: CommentEventSource = {
  subscribe: () => () => {},
};

/**
 * Parse and validate a notification payload; null when it is not a
 * comment event. The channel is shared infrastructure, so any payload
 * shape can arrive — every field is checked before a listener sees it,
 * and a malformed payload is dropped rather than delivered.
 */
export function parseCommentEvent(
  payload: string | undefined,
): CommentEvent | null {
  if (payload === undefined || payload === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const {documentId, threadId, kind, at, annotationId} = parsed as {
    documentId?: unknown;
    threadId?: unknown;
    kind?: unknown;
    at?: unknown;
    annotationId?: unknown;
  };
  if (typeof documentId !== 'string' || documentId.length === 0) return null;
  if (typeof threadId !== 'string' || threadId.length === 0) return null;
  if (kind !== 'created' && kind !== 'updated' && kind !== 'deleted') {
    return null;
  }
  if (typeof at !== 'string' || at.length === 0) return null;
  const event: CommentEvent = {documentId, threadId, kind, at};
  if (typeof annotationId === 'string' && annotationId.length > 0) {
    event.annotationId = annotationId;
  }
  return event;
}

// Reconnect backoff: 1 s doubling to a 30 s cap per outage curve.
const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

function reconnectBackoffMs(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 2 ** (attempt - 1));
}

type CommentEventListenerOptions = {
  connectionString: string;
  onError?: (error: Error) => void;
};

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Document-keyed listener registry shared by the Postgres listener and
 * the in-memory double, so the fan-out the tests exercise is exactly
 * the fan-out production uses. Unsubscribing the last listener of a
 * document drops the whole set so subscriptions cannot leak.
 */
class CommentEventListeners {
  private readonly byDocument = new Map<string, Set<CommentEventHandler>>();

  add(documentId: string, listener: CommentEventHandler): () => void {
    let documentListeners = this.byDocument.get(documentId);
    if (documentListeners === undefined) {
      documentListeners = new Set();
      this.byDocument.set(documentId, documentListeners);
    }
    documentListeners.add(listener);
    return () => {
      const current = this.byDocument.get(documentId);
      if (current === undefined) return;
      current.delete(listener);
      if (current.size === 0) this.byDocument.delete(documentId);
    };
  }

  /**
   * Whether at least one listener is registered for the document —
   * the invariant `add`'s unsubscribe maintains by dropping emptied
   * entries. Reachable from tests through the memory source.
   */
  hasListenersFor(documentId: string): boolean {
    return this.byDocument.has(documentId);
  }

  dispatch(event: CommentEvent, onListenerError?: (error: unknown) => void): void {
    const documentListeners = this.byDocument.get(event.documentId);
    if (documentListeners === undefined) return;
    for (const listener of [...documentListeners]) {
      if (onListenerError === undefined) {
        listener(event);
        continue;
      }
      try {
        listener(event);
      } catch (error) {
        onListenerError(error);
      }
    }
  }
}

/**
 * Postgres LISTEN-backed source for comment change events. It mirrors
 * the content event listener: one dedicated `pg.Client` — never a
 * pooled one, because a parked listener would consume a pool slot and
 * PgBouncer does not pass notifications through — parked on
 * `LISTEN flowdoc_comments`, reconnected with backoff after any loss,
 * and fed through the same defensive parse as publishing. Events fan
 * out only to the subscribers of the event's document; a throwing
 * listener is reported through `onError` and never takes the listener
 * connection down. `start()` resolves once the LISTEN is established;
 * `stop()` ends the connection and cancels any pending reconnect.
 */
export class PostgresCommentEventListener implements CommentEventSource {
  private readonly listeners = new CommentEventListeners();
  private readonly options: CommentEventListenerOptions;
  private client: pg.Client | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopping = false;
  private resolveReady: (() => void) | null = null;

  constructor(options: CommentEventListenerOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    const ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    void this.open(1);
    await ready;
  }

  private scheduleReconnect(attempt: number): void {
    if (this.stopping) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.open(attempt + 1);
    }, reconnectBackoffMs(attempt));
    this.retryTimer.unref();
  }

  private async open(attempt: number): Promise<void> {
    if (this.stopping) return;
    const client = new pg.Client({connectionString: this.options.connectionString});
    // pg emits 'error' both for failed connects and abrupt losses; the
    // sink is attached before connect() so neither is unhandled.
    const dropped = new Promise<void>((resolve) => {
      client.on('error', () => resolve());
      client.on('end', () => resolve());
    });
    try {
      await client.connect();
    } catch (error) {
      this.options.onError?.(asError(error));
      this.scheduleReconnect(attempt);
      return;
    }
    if (this.stopping) {
      void client.end().catch(() => undefined);
      return;
    }

    this.client = client;
    client.on('notification', (message) => {
      if (message.channel !== COMMENT_EVENT_CHANNEL) return;
      const event = parseCommentEvent(message.payload);
      if (event === null) {
        this.options.onError?.(new Error('malformed comment event payload'));
        return;
      }
      this.listeners.dispatch(event, (error) => {
        this.options.onError?.(asError(error));
      });
    });

    try {
      await client.query(`LISTEN ${COMMENT_EVENT_CHANNEL}`);
    } catch (error) {
      this.client = null;
      this.options.onError?.(asError(error));
      void client.end().catch(() => undefined);
      this.scheduleReconnect(attempt);
      return;
    }

    const resolveReady = this.resolveReady;
    this.resolveReady = null;
    resolveReady?.();

    // Park here until the connection drops; a fresh curve restarts below.
    await dropped;
    if (this.client === client) this.client = null;
    this.scheduleReconnect(1);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    const resolveReady = this.resolveReady;
    this.resolveReady = null;
    resolveReady?.();
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const client = this.client;
    this.client = null;
    if (client !== null) {
      await client.end().catch(() => undefined);
    }
  }

  subscribe(documentId: string, listener: CommentEventHandler): () => void {
    return this.listeners.add(documentId, listener);
  }
}

/**
 * In-memory source for tests and local development. `publish` accepts
 * the same two shapes the Postgres listener sees: a `CommentEvent`
 * object, or a raw `pg_notify` payload, which is parsed defensively
 * exactly like a real notification so tests exercise the real delivery
 * path.
 */
export class MemoryCommentEventSource implements CommentEventSource {
  private readonly listeners = new CommentEventListeners();

  subscribe(documentId: string, listener: CommentEventHandler): () => void {
    return this.listeners.add(documentId, listener);
  }

  /**
   * Whether the document still has a registry entry. Test introspection
   * for the cleanup guarantee the SSE route relies on: the entry
   * appears with the first subscriber and is removed by the last
   * unsubscribe, never before, so per-document state cannot leak.
   * Deliberately not part of `CommentEventSource`; production
   * consumers never need it.
   */
  hasSubscribers(documentId: string): boolean {
    return this.listeners.hasListenersFor(documentId);
  }

  publish(eventOrPayload: CommentEvent | string | undefined): void {
    const event =
      typeof eventOrPayload === 'string' || eventOrPayload === undefined
        ? parseCommentEvent(eventOrPayload)
        : eventOrPayload;
    if (event === null) return;
    this.listeners.dispatch(event);
  }
}
