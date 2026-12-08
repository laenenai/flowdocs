import type {AccessClaims} from '../auth-types.js';
import type {TreeEventBus, TreeNotification} from './event-bus.js';
import {projectTreeEvent, treeChanged} from './events.js';
import {
  issueOpaqueSubscriptionCursor,
  parseOpaqueSubscriptionCursor,
  recipientCursorExpiry,
  recipientProjectionHash,
  recipientSubscriptionId,
  toRecipientTreeSnapshot,
  type RecipientTreeDelivery,
  type RecipientTreeSnapshot,
} from './recipient-events.js';
import type {TreeClaims, TreeEvent, TreeEventRow, TreeSnapshot} from './types.js';

export type {TreeEventRow} from './types.js';

/** Internal envelopes; the HTTP formatter strips document IDs from recipient payloads. */
export type TreeEventStreamMessage =
  | {type: 'event'; eventSeq: number; documentId: string; treeVersion: number; event: TreeEvent}
  | {type: 'reset'; eventSeq: number; documentId: string; treeVersion: number; snapshot: TreeSnapshot}
  | {
      type: 'recipient'; documentId: string; delivery: RecipientTreeDelivery;
      eventSeq?: never; event?: never; treeVersion?: never; snapshot?: never;
    };

export type TreeEventHubDeps = {
  bus: TreeEventBus;
  loadEvents(input: {documentIds: string[]; afterEventSeq: number; limit: number}): Promise<TreeEventRow[]>;
  loadSnapshot(input: {documentId: string; claims: TreeClaims; accessClaims?: AccessClaims}): Promise<TreeSnapshot | null>;
  loadHeadEventSeq(documentIds: string[]): Promise<number>;
  loadRetentionFloor?(documentIds: string[]): Promise<number>;
  authorizeDocument?(input: {documentId: string; access: AccessClaims}): Promise<boolean>;
  pageSize?: number;
  catchUpIntervalMs?: number;
  recipientCoalesceMs?: number;
};

export type TreeEventSubscriberInput = {
  documents: string[];
  claims: TreeClaims;
  access?: AccessClaims;
  lastEventSeq: number | null;
  /** Raw recipient-bound Last-Event-ID. Legacy subscribers never use this field. */
  recipientCursor?: string | null;
  send(message: TreeEventStreamMessage): boolean;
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
  recipient: boolean;
  recipientId: string;
  recipientExpiry: number;
  recipientCursor: string | null;
  recipientFresh: Set<string>;
  recipientStates: Map<string, string>;
  recipientReplay: Map<string, string>;
  recipientTimers: Map<string, ReturnType<typeof setTimeout>>;
  recipientFlushing: Set<string>;
};

const DEFAULT_PAGE_SIZE = 200;
const DEFAULT_CATCH_UP_MS = 5_000;
const DEFAULT_RECIPIENT_COALESCE_MS = 250;

function expired(subscriber: Subscriber): boolean {
  const expiresAt = subscriber.access?.expiresAt;
  return expiresAt !== undefined && Date.now() >= expiresAt;
}

export function createTreeEventHub(deps: TreeEventHubDeps): TreeEventHub {
  const pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE;
  const catchUpIntervalMs = deps.catchUpIntervalMs ?? DEFAULT_CATCH_UP_MS;
  const coalesceMs = deps.recipientCoalesceMs ?? DEFAULT_RECIPIENT_COALESCE_MS;
  const loadRetentionFloor = deps.loadRetentionFloor ?? (async () => 0);
  const subscribers = new Set<Subscriber>();
  // Process-local replay evidence only; cursors themselves carry no projection.
  const cursorProjections = new Map<string, {documentId: string; subscriptionId: string; hash: string}>();
  let unsubscribeBus: (() => void) | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let started = false;

  function purgeRecipientState(subscriber: Subscriber, documentId?: string): void {
    if (documentId === undefined) {
      for (const timer of subscriber.recipientTimers.values()) clearTimeout(timer);
      subscriber.recipientTimers.clear();
      subscriber.recipientStates.clear();
      subscriber.recipientReplay.clear();
      subscriber.recipientFresh.clear();
      subscriber.recipientFlushing.clear();
      return;
    }
    const timer = subscriber.recipientTimers.get(documentId);
    if (timer !== undefined) clearTimeout(timer);
    subscriber.recipientTimers.delete(documentId);
    subscriber.recipientStates.delete(documentId);
    subscriber.recipientFlushing.delete(documentId);
    for (const [cursor, state] of cursorProjections) {
      if (state.documentId === documentId) cursorProjections.delete(cursor);
    }
  }

  function closeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    if (expired(subscriber)) {
      for (const [cursor, state] of cursorProjections) {
        if (state.subscriptionId === subscriber.recipientId) cursorProjections.delete(cursor);
      }
    }
    purgeRecipientState(subscriber);
    subscribers.delete(subscriber);
    subscriber.closeTransport?.();
  }

  async function authorized(subscriber: Subscriber, documentId: string): Promise<boolean> {
    if (subscriber.access === undefined || deps.authorizeDocument === undefined) return true;
    try {
      return await deps.authorizeDocument({documentId, access: subscriber.access});
    } catch {
      return false;
    }
  }

  function recipientClaims(subscriber: Subscriber, snapshot: TreeSnapshot): TreeClaims {
    if (snapshot.scope !== 'section' || subscriber.claims.scope === 'section') return subscriber.claims;
    const grant = subscriber.access?.treeGrants?.find((candidate) =>
      candidate.treeId === snapshot.documentId && candidate.nodeId !== undefined && candidate.documentId !== undefined,
    );
    return grant === undefined ? subscriber.claims : {
      ...subscriber.claims, scope: 'section',
      binding: {nodeId: grant.nodeId, documentId: grant.documentId},
    };
  }

  async function currentRecipientSnapshot(subscriber: Subscriber, documentId: string): Promise<RecipientTreeSnapshot | null> {
    const snapshot = await deps.loadSnapshot({
      documentId, claims: subscriber.claims, accessClaims: subscriber.access,
    });
    return snapshot === null ? null : toRecipientTreeSnapshot(snapshot, recipientClaims(subscriber, snapshot));
  }

  async function sendReset(subscriber: Subscriber): Promise<void> {
    if (expired(subscriber)) {
      closeSubscriber(subscriber);
      return;
    }
    const documents = [...subscriber.documents];
    const eventSeq = await deps.loadHeadEventSeq(documents);
    for (const documentId of documents) {
      if (subscriber.closed) return;
      if (!(await authorized(subscriber, documentId))) {
        closeSubscriber(subscriber);
        return;
      }
      const snapshot = await deps.loadSnapshot({
        documentId, claims: subscriber.claims, accessClaims: subscriber.access,
      });
      if (snapshot === null || snapshot.scope === 'section') continue;
      const accepted = subscriber.send({
        type: 'reset', eventSeq, documentId, treeVersion: snapshot.treeVersion, snapshot,
      });
      if (!accepted) {
        closeSubscriber(subscriber);
        return;
      }
    }
    subscriber.lastEventSeq = eventSeq;
  }

  function issueCursor(subscriber: Subscriber): string {
    return issueOpaqueSubscriptionCursor({
      subscriptionId: subscriber.recipientId,
      eventSeq: subscriber.lastEventSeq,
      expiresAt: subscriber.recipientExpiry,
    });
  }

  function sendRecipient(subscriber: Subscriber, documentId: string, delivery: RecipientTreeDelivery, hash: string): boolean {
    const accepted = subscriber.send({type: 'recipient', documentId, delivery});
    if (!accepted) {
      closeSubscriber(subscriber);
      return false;
    }
    cursorProjections.set(delivery.cursor, {documentId, subscriptionId: subscriber.recipientId, hash});
    if (cursorProjections.size > 10_000) cursorProjections.delete(cursorProjections.keys().next().value!);
    return true;
  }

  async function deliverRecipientSnapshot(subscriber: Subscriber, documentId: string, forceSnapshot: boolean): Promise<void> {
    if (subscriber.closed || subscriber.recipientFlushing.has(documentId)) return;
    subscriber.recipientFlushing.add(documentId);
    try {
      if (expired(subscriber) || !(await authorized(subscriber, documentId))) {
        closeSubscriber(subscriber);
        return;
      }
      // Coalesce to a single head/projection pair, never to raw event metadata.
      subscriber.lastEventSeq = Math.max(subscriber.lastEventSeq, await deps.loadHeadEventSeq([documentId]));
      const snapshot = await currentRecipientSnapshot(subscriber, documentId);
      if (snapshot === null) {
        closeSubscriber(subscriber);
        return;
      }
      const hash = recipientProjectionHash(snapshot);
      const previous = subscriber.recipientReplay.get(documentId) ?? subscriber.recipientStates.get(documentId);
      subscriber.recipientReplay.delete(documentId);
      if (forceSnapshot || previous === undefined) {
        if (!sendRecipient(subscriber, documentId, {type: 'tree.snapshot', cursor: issueCursor(subscriber), snapshot}, hash)) return;
      } else if (previous !== hash) {
        if (!sendRecipient(subscriber, documentId, {type: 'tree.invalidated', cursor: issueCursor(subscriber)}, hash)) return;
      } else {
        subscriber.recipientStates.set(documentId, hash);
        return; // Hidden-only activity is byte-for-byte silent.
      }
      subscriber.recipientStates.set(documentId, hash);
    } finally {
      subscriber.recipientFlushing.delete(documentId);
    }
  }

  function scheduleRecipient(subscriber: Subscriber, documentId: string, forceSnapshot = false): void {
    if (forceSnapshot) subscriber.recipientFresh.add(documentId);
    if (subscriber.recipientTimers.has(documentId)) return;
    const timer = setTimeout(() => {
      subscriber.recipientTimers.delete(documentId);
      const fresh = subscriber.recipientFresh.has(documentId);
      subscriber.recipientFresh.delete(documentId);
      void deliverRecipientSnapshot(subscriber, documentId, fresh).catch((error) => {
        console.error('tree events: recipient projection failed', error);
      });
    }, coalesceMs);
    timer.unref();
    subscriber.recipientTimers.set(documentId, timer);
  }

  async function flushRecipientOnce(subscriber: Subscriber): Promise<void> {
    if (expired(subscriber)) {
      closeSubscriber(subscriber);
      return;
    }
    const documents = [...subscriber.documents];
    for (const documentId of documents) {
      if (!(await authorized(subscriber, documentId))) {
        purgeRecipientState(subscriber);
        closeSubscriber(subscriber);
        return;
      }
    }
    const rows = await deps.loadEvents({
      documentIds: documents, afterEventSeq: subscriber.lastEventSeq, limit: pageSize,
    });
    const seen = new Set<string>();
    for (const row of rows) {
      if (subscriber.closed || row.eventSeq <= subscriber.lastEventSeq || !subscriber.documents.has(row.documentId)) continue;
      subscriber.lastEventSeq = row.eventSeq;
      seen.add(row.documentId);
      const migration = row.event.type === 'tree.migration.applied' || row.event.type === 'tree.migration.grants.approved';
      if (migration) purgeRecipientState(subscriber, row.documentId);
      scheduleRecipient(subscriber, row.documentId, migration);
    }
    for (const documentId of documents) {
      if (!seen.has(documentId) && !subscriber.recipientTimers.has(documentId)) subscriber.recipientReplay.delete(documentId);
    }
    if (rows.length === pageSize) subscriber.dirty = true;
  }

  async function flushLegacyOnce(subscriber: Subscriber): Promise<void> {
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
      documentIds: [...subscriber.documents], afterEventSeq: subscriber.lastEventSeq, limit: pageSize,
    });
    for (const row of rows) {
      if (subscriber.closed || row.eventSeq <= subscriber.lastEventSeq || !subscriber.documents.has(row.documentId)) continue;
      if (expired(subscriber) || !(await authorized(subscriber, row.documentId))) {
        closeSubscriber(subscriber);
        return;
      }
      const snapshot = await deps.loadSnapshot({
        documentId: row.documentId, claims: subscriber.claims, accessClaims: subscriber.access,
      });
      let projected = projectTreeEvent(row.event, snapshot);
      if (projected.type === 'tree.restored' && subscriber.claims.role !== 'owner') {
        projected = treeChanged(row.treeVersion, row.event.at);
      }
      const hidden = projected.type === 'tree.changed' && row.event.type !== 'tree.changed';
      if (hidden && subscriber.replaying) {
        await sendReset(subscriber);
        return;
      }
      const accepted = subscriber.send({
        type: 'event', eventSeq: row.eventSeq, documentId: row.documentId,
        treeVersion: row.treeVersion, event: projected,
      });
      subscriber.lastEventSeq = row.eventSeq;
      if (!accepted) {
        closeSubscriber(subscriber);
        return;
      }
    }
    if (rows.length === pageSize) subscriber.dirty = true;
  }

  async function flush(subscriber: Subscriber): Promise<void> {
    if (subscriber.closed) return;
    if (subscriber.flushing) {
      subscriber.dirty = true;
      return;
    }
    subscriber.flushing = true;
    try {
      do {
        subscriber.dirty = false;
        await (subscriber.recipient ? flushRecipientOnce(subscriber) : flushLegacyOnce(subscriber));
      } while (subscriber.dirty && !subscriber.closed);
    } catch (error) {
      subscriber.dirty = false;
      console.error('tree events: subscriber flush failed', error);
    } finally {
      subscriber.flushing = false;
    }
  }

  async function catchUp(): Promise<void> {
    await Promise.all([...subscribers].map((subscriber) => flush(subscriber)));
  }

  async function initializeRecipient(subscriber: Subscriber): Promise<void> {
    if (expired(subscriber)) {
      closeSubscriber(subscriber);
      return;
    }
    for (const documentId of subscriber.documents) {
      if (!(await authorized(subscriber, documentId))) {
        closeSubscriber(subscriber);
        return;
      }
    }
    const cursor = subscriber.recipientCursor === null ? null : parseOpaqueSubscriptionCursor(
      subscriber.recipientCursor,
      {subscriptionId: subscriber.recipientId},
    );
    if (cursor === null) {
      // No cursor starts at live head. A malformed, foreign, expired, or unknown
      // cursor gets a fresh projection, never owner-style historical replay.
      const replay = subscriber.recipientCursor !== null;
      subscriber.lastEventSeq = await deps.loadHeadEventSeq([...subscriber.documents]);
      if (!replay) {
        for (const documentId of subscriber.documents) {
          const snapshot = await currentRecipientSnapshot(subscriber, documentId);
          if (snapshot === null) {
            closeSubscriber(subscriber);
            return;
          }
          subscriber.recipientStates.set(documentId, recipientProjectionHash(snapshot));
        }
        return;
      }
    } else {
      subscriber.lastEventSeq = cursor.eventSeq;
      const remembered = cursorProjections.get(subscriber.recipientCursor!);
      for (const documentId of subscriber.documents) {
        const snapshot = await currentRecipientSnapshot(subscriber, documentId);
        if (snapshot === null) {
          closeSubscriber(subscriber);
          return;
        }
        const current = recipientProjectionHash(snapshot);
        subscriber.recipientStates.set(documentId, current);
        subscriber.recipientReplay.set(
          documentId,
          remembered?.documentId === documentId && remembered.subscriptionId === subscriber.recipientId
            ? remembered.hash
            : current,
        );
      }
      await flush(subscriber);
      return;
    }

    for (const documentId of subscriber.documents) {
      await deliverRecipientSnapshot(subscriber, documentId, true);
      if (subscriber.closed) return;
    }
  }

  const hub: TreeEventHub = {
    async start() {
      if (started) return;
      started = true;
      await deps.bus.start();
      unsubscribeBus = deps.bus.subscribe((notification) => {
        void hub.handleNotification(notification).catch((error) => {
          console.error('tree events: notification handler failed', error);
        });
      });
      interval = setInterval(() => { void catchUp(); }, catchUpIntervalMs);
      interval.unref();
    },

    async stop() {
      started = false;
      if (interval !== null) clearInterval(interval);
      interval = null;
      unsubscribeBus?.();
      unsubscribeBus = null;
      for (const subscriber of [...subscribers]) closeSubscriber(subscriber);
      subscribers.clear();
      await deps.bus.stop();
    },

    async subscribe(input) {
      const recipient = input.claims.role !== 'owner';
      const replaying = !recipient && input.lastEventSeq !== null;
      const documents = [...input.documents];
      const subscriber: Subscriber = {
        documents: new Set(documents), claims: input.claims,
        ...(input.access === undefined ? {} : {access: input.access}),
        lastEventSeq: recipient ? 0 : input.lastEventSeq ?? await deps.loadHeadEventSeq(documents),
        send: input.send,
        ...(input.closeTransport === undefined ? {} : {closeTransport: input.closeTransport}),
        replaying, resetRequired: replaying && await loadRetentionFloor(documents) > (input.lastEventSeq ?? 0) + 1,
        flushing: false, dirty: false, closed: false, recipient,
        recipientId: recipientSubscriptionId({documents, access: input.access}),
        recipientExpiry: recipientCursorExpiry(input.access),
        recipientCursor: recipient ? input.recipientCursor ?? null : null,
        recipientFresh: new Set(), recipientStates: new Map(), recipientReplay: new Map(),
        recipientTimers: new Map(), recipientFlushing: new Set(),
      };
      subscribers.add(subscriber);
      try {
        if (recipient) await initializeRecipient(subscriber);
        else await flush(subscriber);
      } finally {
        subscriber.replaying = false;
      }
      return {close() { closeSubscriber(subscriber); }};
    },

    async handleNotification(notification) {
      const targets = [...subscribers].filter((subscriber) =>
        !subscriber.closed && subscriber.documents.has(notification.documentId),
      );
      await Promise.all(targets.map((subscriber) => flush(subscriber)));
    },

    catchUp,
  };
  return hub;
}
