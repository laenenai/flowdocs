/**
 * Tree event wake-up bus.
 *
 * The durable source of truth is `document_tree_events` in Postgres. The bus
 * only tells each instance that a document has new rows; the hub always reads
 * the table for replay and ordering. That keeps a missed wake-up recoverable
 * by catch-up and lets the transport change without changing delivery
 * semantics.
 *
 * A NATS implementation can publish to `flowdoc.tree` and subscribe to the
 * same subject. It must remain a wake-up only: core NATS is at-most-once, so
 * the Postgres event table still owns replay.
 */

import pg from 'pg';

import {pool} from '../db-pool.js';
import {operationalError} from '../observability.js';

export type TreeNotification = {
  documentId: string;
  eventSeq: number;
  treeVersion: number;
  /** Review/lock rows wake SSE subscribers without fencing editing rooms. */
  invalidateRooms?: boolean;
};

export type TreeEventHandler = (notification: TreeNotification) => void;

export interface TreeEventBus {
  start(): Promise<void>;
  stop(): Promise<void>;
  publish(notification: TreeNotification): Promise<void>;
  subscribe(handler: TreeEventHandler): () => void;
}

export const TREE_EVENT_CHANNEL = 'document_tree';

const RECONNECT_BACKOFF_INITIAL_MS = 1_000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;

function reconnectBackoffMs(attempt: number): number {
  return Math.min(
    RECONNECT_BACKOFF_MAX_MS,
    RECONNECT_BACKOFF_INITIAL_MS * 2 ** (attempt - 1),
  );
}

export function parseTreeNotification(payload: string): TreeNotification | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const {documentId, eventSeq, treeVersion, invalidateRooms} = parsed as {
    documentId?: unknown;
    eventSeq?: unknown;
    treeVersion?: unknown;
    invalidateRooms?: unknown;
  };
  if (
    typeof documentId !== 'string' ||
    documentId.length === 0 ||
    typeof eventSeq !== 'number' ||
    !Number.isSafeInteger(eventSeq) ||
    eventSeq <= 0 ||
    typeof treeVersion !== 'number' ||
    !Number.isSafeInteger(treeVersion) ||
    treeVersion <= 0 ||
    (invalidateRooms !== undefined && typeof invalidateRooms !== 'boolean')
  ) {
    return null;
  }
  return {
    documentId,
    eventSeq,
    treeVersion,
    ...(invalidateRooms === undefined ? {} : {invalidateRooms}),
  };
}

export class MemoryTreeEventBus implements TreeEventBus {
  private readonly handlers = new Set<TreeEventHandler>();
  private started = false;

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.handlers.clear();
  }

  async publish(notification: TreeNotification): Promise<void> {
    if (!this.started) {
      return;
    }
    for (const handler of [...this.handlers]) {
      handler(notification);
    }
  }

  subscribe(handler: TreeEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
}

type PostgresTreeEventBusOptions = {
  connectionString: string;
  /** Called after a LISTEN reconnect; the hub should catch up. */
  onReconnect?: () => void;
  /** Called with the listener health; useful for metrics later. */
  onStateChange?: (up: boolean) => void;
};

export class PostgresTreeEventBus implements TreeEventBus {
  private readonly handlers = new Set<TreeEventHandler>();
  private client: pg.Client | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly options: PostgresTreeEventBusOptions;
  private started = false;
  private stopping = false;
  private everConnected = false;
  private resolveReady: (() => void) | null = null;

  constructor(options: PostgresTreeEventBusOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopping = false;
    const ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    void this.open(1);
    await ready;
  }

  private scheduleReconnect(attempt: number): void {
    if (this.stopping) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.open(attempt + 1);
    }, reconnectBackoffMs(attempt));
    this.retryTimer.unref();
  }

  private async open(attempt: number): Promise<void> {
    if (this.stopping) {
      return;
    }
    const client = new pg.Client({connectionString: this.options.connectionString});
    const dropped = new Promise<void>((resolve) => {
      client.on('error', () => resolve());
      client.on('end', () => resolve());
    });
    try {
      await client.connect();
    } catch {
      operationalError('TreeEventListenerFailed','/api/events');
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
      if (message.channel !== TREE_EVENT_CHANNEL) {
        return;
      }
      const notification = parseTreeNotification(message.payload ?? '');
      if (notification === null) {
        operationalError('TreeEventListenerFailed','/api/events');
        return;
      }
      for (const handler of [...this.handlers]) {
        try {
          handler(notification);
        } catch (error) {
          operationalError('TreeEventListenerFailed','/api/events');
        }
      }
    });

    try {
      await client.query(`LISTEN ${TREE_EVENT_CHANNEL}`);
    } catch (error) {
      this.client = null;
      this.options.onStateChange?.(false);
      operationalError('TreeEventListenerFailed','/api/events');
      void client.end().catch(() => undefined);
      this.scheduleReconnect(attempt);
      return;
    }

    const isReconnect = this.everConnected;
    this.everConnected = true;
    const resolveReady = this.resolveReady;
    this.resolveReady = null;
    resolveReady?.();
    this.options.onStateChange?.(true);
    if (isReconnect) {
      try {
        this.options.onReconnect?.();
      } catch (error) {
        operationalError('TreeEventListenerFailed','/api/events');
      }
    }

    await dropped;
    if (this.client === client) {
      this.client = null;
    }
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

  async publish(notification: TreeNotification): Promise<void> {
    await pool.query(`SELECT pg_notify($1, $2)`, [
      TREE_EVENT_CHANNEL,
      JSON.stringify(notification),
    ]);
  }

  subscribe(handler: TreeEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }
}
