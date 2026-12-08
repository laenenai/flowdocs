import type {AccessClaims} from '../auth-types.js';
import type {TreeEventBus, TreeNotification} from './event-bus.js';
import {projectTreeEvent, treeChanged} from './events.js';
import type {
  TreeClaims,
  TreeEvent,
  TreeEventRow,
  TreeSnapshot,
} from './types.js';

export type {TreeEventRow} from './types.js';

/**
 * One message on the tab-scoped SSE stream.
 *
 * `event` messages advance the global `eventSeq` cursor. A `reset` message
 * replaces one document with a fresh filtered snapshot; its `eventSeq` is the
 * new cursor, so the client does not re-replay hidden rows it must not see.
 */
export type TreeEventStreamMessage =
  | {
      type: 'event';
      eventSeq: number;
      documentId: string;
      treeVersion: number;
      event: TreeEvent;
    }
  | {
      type: 'reset';
      eventSeq: number;
      documentId: string;
      treeVersion: number;
      snapshot: TreeSnapshot;
    };

export type TreeEventHubDeps = {
  bus: TreeEventBus;
  loadEvents(input: {
    documentIds: string[];
    afterEventSeq: number;
    limit: number;
  }): Promise<TreeEventRow[]>;
  loadSnapshot(input: {
    documentId: string;
    claims: TreeClaims;
    accessClaims?: AccessClaims;
  }): Promise<TreeSnapshot | null>;
  /** The newest cursor for these documents; 0 when they have no events. */
  loadHeadEventSeq(documentIds: string[]): Promise<number>;
  /** The oldest retained cursor for these documents; 0 when none. */
  loadRetentionFloor?(documentIds: string[]): Promise<number>;
  /**
   * Re-checks the token scope against the current document location. The
   * stream is long-lived, so connection-time authorization is not enough.
   */
  authorizeDocument?(input: {
    documentId: string;
    access: AccessClaims;
  }): Promise<boolean>;
  pageSize?: number;
  catchUpIntervalMs?: number;
};

export type TreeEventSubscriberInput = {
  documents: string[];
  claims: TreeClaims;
  /** Full token claims, retained for expiry and scope revalidation. */
  access?: AccessClaims;
  /**
   * `null` means a new tab with no `Last-Event-ID`: attach live from the
   * current head instead of replaying history.
   */
  lastEventSeq: number | null;
  /** Return false when the transport is closed and the subscriber must go. */
  send(message: TreeEventStreamMessage): boolean;
  /** End the underlying transport when the hub drops the subscriber. */
  closeTransport?(): void;
};

export type TreeEventHub = {
  start(): Promise<void>;
  stop(): Promise<void>;
  subscribe(input: TreeEventSubscriberInput): Promise<{close(): void}>;
  handleNotification(notification: TreeNotification): Promise<void>;
  catchUp(): Promise<void>;
};

type Subscriber = {
  documents: Set<string>;
  claims: TreeClaims;
  access?: AccessClaims;
  lastEventSeq: number;
  send: TreeEventSubscriberInput['send'];
  closeTransport?: () => void;
  replaying: boolean;
  resetRequired: boolean;
  flushing: boolean;
  dirty: boolean;
  closed: boolean;
};

const DEFAULT_PAGE_SIZE = 200;
const DEFAULT_CATCH_UP_MS = 5_000;

function expired(subscriber: Subscriber): boolean {
  const expiresAt = subscriber.access?.expiresAt;
  return expiresAt !== undefined && Date.now() >= expiresAt;
}

/**
 * Per-instance SSE fan-out hub.
 *
 * The bus is only a wake-up. The hub always reads the durable event table,
 * projects every row against the caller's current visibility, and advances
 * the subscriber's `event_seq` cursor. A replay/live race cannot drop an
 * event: a notification that arrives while a flush is running sets `dirty`,
 * and the same subscriber flushes again.
 */
export function createTreeEventHub(deps: TreeEventHubDeps): TreeEventHub {
  const pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE;
  const catchUpIntervalMs = deps.catchUpIntervalMs ?? DEFAULT_CATCH_UP_MS;
  const loadRetentionFloor = deps.loadRetentionFloor ?? (async () => 0);
  const subscribers = new Set<Subscriber>();
  let unsubscribeBus: (() => void) | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let started = false;

  function closeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) {
      return;
    }
    subscriber.closed = true;
    subscribers.delete(subscriber);
    subscriber.closeTransport?.();
  }

  async function authorized(
    subscriber: Subscriber,
    documentId: string,
  ): Promise<boolean> {
    if (subscriber.access === undefined || deps.authorizeDocument === undefined) {
      return true;
    }
    try {
      return await deps.authorizeDocument({
        documentId,
        access: subscriber.access,
      });
    } catch {
      return false;
    }
  }

  async function sendReset(subscriber: Subscriber): Promise<void> {
    if (expired(subscriber)) {
      closeSubscriber(subscriber);
      return;
    }
    const documents = [...subscriber.documents];
    const eventSeq = await deps.loadHeadEventSeq(documents);
    for (const documentId of documents) {
      if (subscriber.closed) {
        return;
      }
      if (!(await authorized(subscriber, documentId))) {
        closeSubscriber(subscriber);
        return;
      }
      const snapshot = await deps.loadSnapshot({
        documentId,
        claims: subscriber.claims,
        accessClaims: subscriber.access,
      });
      // Legacy SSE resets are version-bearing. Scoped recipient delivery is a
      // separate projection contract; never fabricate an undefined version here.
      if (snapshot === null || snapshot.scope === 'section') {
        continue;
      }
      const accepted = subscriber.send({
        type: 'reset',
        eventSeq,
        documentId,
        treeVersion: snapshot.treeVersion,
        snapshot,
      });
      if (!accepted) {
        closeSubscriber(subscriber);
        return;
      }
    }
    subscriber.lastEventSeq = eventSeq;
  }

  async function flushOnce(subscriber: Subscriber): Promise<void> {
    if (expired(subscriber)) {
      closeSubscriber(subscriber);
      return;
    }

    if (subscriber.resetRequired) {
      subscriber.resetRequired = false;
      await sendReset(subscriber);
      return;
    }

    const rows = await deps.loadEvents({
      documentIds: [...subscriber.documents],
      afterEventSeq: subscriber.lastEventSeq,
      limit: pageSize,
    });

    for (const row of rows) {
      if (subscriber.closed) {
        return;
      }
      if (row.eventSeq <= subscriber.lastEventSeq) {
        continue;
      }
      if (!subscriber.documents.has(row.documentId)) {
        continue;
      }
      if (expired(subscriber)) {
        closeSubscriber(subscriber);
        return;
      }
      if (!(await authorized(subscriber, row.documentId))) {
        closeSubscriber(subscriber);
        return;
      }

      // Reload visibility before every event. Tree events are low-volume, and
      // this closes the revocation window where an ACL change would otherwise
      // let a now-hidden node's event through.
      const snapshot = await deps.loadSnapshot({
        documentId: row.documentId,
        claims: subscriber.claims,
        accessClaims: subscriber.access,
      });
      let projected = projectTreeEvent(row.event, snapshot);
      // A restore names the recorded version it rebuilt from — history is
      // owner-only, so a non-owner gets only the generic change signal and
      // refetches the filtered snapshot. The replacement is a `tree.changed`,
      // so a replaying non-owner takes the reset path below like any other
      // invisible structural change.
      if (projected.type === 'tree.restored' && subscriber.claims.role !== 'owner') {
        projected = treeChanged(row.treeVersion, row.event.at);
      }
      const hidden =
        projected.type === 'tree.changed' &&
        row.event.type !== 'tree.changed';

      // During replay the client is carrying an older snapshot. A hidden
      // node-specific row means its visibility changed since that cursor, so
      // replace the snapshot rather than replaying an event that names it.
      if (hidden && subscriber.replaying) {
        await sendReset(subscriber);
        return;
      }

      const accepted = subscriber.send({
        type: 'event',
        eventSeq: row.eventSeq,
        documentId: row.documentId,
        treeVersion: row.treeVersion,
        event: projected,
      });
      subscriber.lastEventSeq = row.eventSeq;
      if (!accepted) {
        closeSubscriber(subscriber);
        return;
      }
    }

    // A full page means there may be more; run another flush from the new
    // cursor even if no notification arrives.
    if (rows.length === pageSize) {
      subscriber.dirty = true;
    }
  }

  async function flush(subscriber: Subscriber): Promise<void> {
    if (subscriber.closed) {
      return;
    }
    if (subscriber.flushing) {
      subscriber.dirty = true;
      return;
    }
    subscriber.flushing = true;
    try {
      do {
        subscriber.dirty = false;
        await flushOnce(subscriber);
      } while (subscriber.dirty && !subscriber.closed);
    } catch (error) {
      // Do not spin on a persistent database failure. The periodic catch-up
      // and the next notification retry from the same cursor.
      subscriber.dirty = false;
      console.error('tree events: subscriber flush failed', error);
    } finally {
      subscriber.flushing = false;
    }
  }

  async function catchUp(): Promise<void> {
    await Promise.all([...subscribers].map((subscriber) => flush(subscriber)));
  }

  const hub: TreeEventHub = {
    async start() {
      if (started) {
        return;
      }
      started = true;
      await deps.bus.start();
      unsubscribeBus = deps.bus.subscribe((notification) => {
        void hub.handleNotification(notification).catch((error) => {
          console.error('tree events: notification handler failed', error);
        });
      });
      interval = setInterval(() => {
        void catchUp();
      }, catchUpIntervalMs);
      interval.unref();
    },

    async stop() {
      started = false;
      if (interval !== null) {
        clearInterval(interval);
        interval = null;
      }
      unsubscribeBus?.();
      unsubscribeBus = null;
      for (const subscriber of [...subscribers]) {
        closeSubscriber(subscriber);
      }
      subscribers.clear();
      await deps.bus.stop();
    },

    async subscribe(input) {
      const replaying = input.lastEventSeq !== null;
      const cursor =
        input.lastEventSeq ?? (await deps.loadHeadEventSeq(input.documents));
      const floor = replaying
        ? await loadRetentionFloor(input.documents)
        : 0;
      const subscriber: Subscriber = {
        documents: new Set(input.documents),
        claims: input.claims,
        ...(input.access === undefined ? {} : {access: input.access}),
        lastEventSeq: cursor,
        send: input.send,
        ...(input.closeTransport === undefined
          ? {}
          : {closeTransport: input.closeTransport}),
        replaying,
        resetRequired: replaying && floor > 0 && cursor + 1 < floor,
        flushing: false,
        dirty: false,
        closed: false,
      };

      subscribers.add(subscriber);
      try {
        // Replay or reset before returning; notifications that arrive during
        // this flush set `dirty` and are picked up by the same subscriber.
        await flush(subscriber);
      } finally {
        subscriber.replaying = false;
      }

      return {
        close() {
          closeSubscriber(subscriber);
        },
      };
    },

    async handleNotification(notification: TreeNotification) {
      const targets = [...subscribers].filter(
        (subscriber) =>
          !subscriber.closed &&
          subscriber.documents.has(notification.documentId),
      );
      await Promise.all(targets.map((subscriber) => flush(subscriber)));
    },

    catchUp,
  };

  return hub;
}
