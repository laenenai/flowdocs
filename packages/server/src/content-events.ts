import pg from 'pg';

import {pool} from './db-pool.js';
import {operationalError} from './observability.js';

/**
 * Transient content-change wake-ups for the continuous FlowDoc reader.
 *
 * Unlike `document_tree_events`, this is not a replay log: a missed wake-up
 * only means a preview stays stale until the next change, an SSE reconnect,
 * or activation. The preview remains correct because activation opens the
 * live collaboration room. Publishing happens after a revision store commits,
 * so the signal follows the same debounce as persistence.
 */
export const CONTENT_EVENT_CHANNEL = 'document_content';

export type ContentChange = {documentId: string};
export type ContentChangeHandler = (change: ContentChange) => void;

export interface ContentEventSource {
  subscribe(handler: ContentChangeHandler): () => void;
}

/** A source that never fires; used by tests and API-only embeddings. */
export const NO_CONTENT_EVENTS: ContentEventSource = {
  subscribe: () => () => {},
};

export function parseContentChange(payload: string | undefined): ContentChange | null {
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
  const documentId = (parsed as {documentId?: unknown}).documentId;
  if (typeof documentId !== 'string' || documentId.length === 0) {
    return null;
  }
  return {documentId};
}

/** Publishes one post-commit content change to every listening instance. */
export async function notifyContentChanged(documentId: string): Promise<void> {
  await pool.query('SELECT pg_notify($1, $2)', [
    CONTENT_EVENT_CHANNEL,
    JSON.stringify({documentId} satisfies ContentChange),
  ]);
}

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

function reconnectBackoffMs(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_INITIAL_MS * 2 ** (attempt - 1));
}

type ContentChangeListenerOptions = {
  connectionString: string;
  onStateChange?: (up: boolean) => void;
};

/**
 * Postgres LISTEN-backed source for content-change wake-ups. It mirrors the
 * tree event bus reconnect behavior: a dropped listener reconnects with
 * backoff, and an at-most-once signal is acceptable because previews also
 * refresh on activation and on any later change.
 */
export class PostgresContentChangeListener implements ContentEventSource {
  private readonly handlers = new Set<ContentChangeHandler>();
  private readonly options: ContentChangeListenerOptions;
  private client: pg.Client | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopping = false;
  private resolveReady: (() => void) | null = null;

  constructor(options: ContentChangeListenerOptions) {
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
    const dropped = new Promise<void>((resolve) => {
      client.on('error', () => resolve());
      client.on('end', () => resolve());
    });
    try {
      await client.connect();
    } catch {
      operationalError('ContentEventListenerFailed', '/api/content-events');
      this.options.onStateChange?.(false);
      this.scheduleReconnect(attempt);
      return;
    }
    if (this.stopping) {
      void client.end().catch(() => undefined);
      return;
    }

    this.client = client;
    client.on('notification', (message) => {
      if (message.channel !== CONTENT_EVENT_CHANNEL) return;
      const change = parseContentChange(message.payload);
      if (change === null) {
        operationalError('ContentEventListenerFailed', '/api/content-events');
        return;
      }
      for (const handler of [...this.handlers]) {
        try {
          handler(change);
        } catch {
          operationalError('ContentEventListenerFailed', '/api/content-events');
        }
      }
    });

    try {
      await client.query(`LISTEN ${CONTENT_EVENT_CHANNEL}`);
    } catch {
      this.client = null;
      this.options.onStateChange?.(false);
      operationalError('ContentEventListenerFailed', '/api/content-events');
      void client.end().catch(() => undefined);
      this.scheduleReconnect(attempt);
      return;
    }

    const resolveReady = this.resolveReady;
    this.resolveReady = null;
    resolveReady?.();
    this.options.onStateChange?.(true);

    await dropped;
    if (this.client === client) this.client = null;
    this.options.onStateChange?.(false);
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

  subscribe(handler: ContentChangeHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
}

/** In-memory source for tests and single-process embeddings. */
export class MemoryContentEventSource implements ContentEventSource {
  private readonly handlers = new Set<ContentChangeHandler>();

  subscribe(handler: ContentChangeHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  publish(change: ContentChange): void {
    for (const handler of [...this.handlers]) handler(change);
  }
}
