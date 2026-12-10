import type {AccessClaims} from '../auth-types.js';
import {operationalError} from '../observability.js';
import type {TreeEventBus, TreeNotification} from './event-bus.js';
import {projectTreeEvent, treeChanged} from './events.js';
import {
  issueOpaqueSubscriptionCursor,
  parseOpaqueSubscriptionCursor,
  createRecipientCursorStore,
  recipientCursorExpiry,
  recipientProjectionHash,
  recipientSubscriptionId,
  toRecipientTreeSnapshot,
  type RecipientTreeDelivery,
  type RecipientTreeSnapshot,
  type RecipientCursorStore,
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
  /** True for a schema-1 pinned tree; null snapshots must then fail closed. */
  isPinnedTree?(documentId: string): Promise<boolean>;
  loadRetentionFloor?(documentIds: string[]): Promise<number>;
  authorizeDocument?(input: {documentId: string; access: AccessClaims}): Promise<boolean>;
  pageSize?: number;
  catchUpIntervalMs?: number;
  recipientCoalesceMs?: number;
  recipientCursorStore?: RecipientCursorStore;
};

export type TreeEventSubscriberInput = {
  documents: string[];
  claims: TreeClaims;
  access?: AccessClaims;
  /** Exact per-document contexts; never substitute the first document's grants. */
  accessByDocument?: ReadonlyMap<string, AccessClaims>;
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
  accessByDocument: ReadonlyMap<string, AccessClaims>;
  lastEventSeq: number;
  /** Read-ahead pointer only; issued cursors advance solely after delivery. */
  recipientReadSeq: number;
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
  /**
   * Pending recipient invalidation kind per document. Absent means structural
   * (unknown/reconnect gaps must remount). `version` lets a delivery consume
   * only the events observed before it started.
   */
  recipientPending: Map<string, {structural: boolean; version: number}>;
  recipientTimers: Map<string, ReturnType<typeof setTimeout>>;
  recipientFlushing: Set<string>;
};

const DEFAULT_PAGE_SIZE = 200;
const DEFAULT_CATCH_UP_MS = 5_000;
const DEFAULT_RECIPIENT_COALESCE_MS = 250;

function accessFor(subscriber: Subscriber, documentId: string): AccessClaims | undefined {
  return subscriber.accessByDocument.get(documentId) ?? subscriber.access;
}

function claimsFor(subscriber: Subscriber, documentId: string): TreeClaims {
  const access = accessFor(subscriber, documentId);
  return access === undefined ? subscriber.claims : {...subscriber.claims, role: access.role};
}

function expired(subscriber: Subscriber): boolean {
  if (subscriber.recipient) {
    return [...subscriber.documents].some((documentId) => {
      const expiresAt = accessFor(subscriber, documentId)?.expiresAt;
      return expiresAt !== undefined && Date.now() >= expiresAt;
    });
  }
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
  const cursorProjections = deps.recipientCursorStore ?? createRecipientCursorStore();
  let unsubscribeBus: (() => void) | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let started = false;

  function purgeRecipientState(subscriber: Subscriber, documentId?: string): void {
    if (documentId === undefined) {
      for (const timer of subscriber.recipientTimers.values()) clearTimeout(timer);
      subscriber.recipientTimers.clear();
      subscriber.recipientStates.clear();
      subscriber.recipientReplay.clear();
      subscriber.recipientPending.clear();
      subscriber.recipientFresh.clear();
      subscriber.recipientFlushing.clear();
      return;
    }
    const timer = subscriber.recipientTimers.get(documentId);
    if (timer !== undefined) clearTimeout(timer);
    subscriber.recipientTimers.delete(documentId);
    subscriber.recipientStates.delete(documentId);
    subscriber.recipientPending.delete(documentId);
    subscriber.recipientFlushing.delete(documentId);
    cursorProjections.deleteForDocument(documentId);
  }

  function closeSubscriber(subscriber: Subscriber): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    if (expired(subscriber)) {
      cursorProjections.deleteForSubscription(subscriber.recipientId);
    }
    purgeRecipientState(subscriber);
    subscribers.delete(subscriber);
    subscriber.closeTransport?.();
  }

  async function authorized(subscriber: Subscriber, documentId: string): Promise<boolean> {
    const access = accessFor(subscriber, documentId);
    if (access === undefined || deps.authorizeDocument === undefined) return true;
    try {
      return await deps.authorizeDocument({documentId, access});
    } catch {
      return false;
    }
  }

  function recipientClaims(subscriber: Subscriber, snapshot: TreeSnapshot): TreeClaims {
    const claims = claimsFor(subscriber, snapshot.documentId);
    if (snapshot.scope !== 'section' || claims.scope === 'section') return claims;
    const grant = accessFor(subscriber, snapshot.documentId)?.treeGrants?.find((candidate) =>
      candidate.treeId === snapshot.documentId && candidate.nodeId !== undefined && candidate.documentId !== undefined,
    );
    return grant === undefined ? claims : {
      ...claims, scope: 'section',
      binding: {nodeId: grant.nodeId, documentId: grant.documentId},
    };
  }

  async function currentRecipientSnapshot(subscriber: Subscriber, documentId: string): Promise<RecipientTreeSnapshot | null> {
    const snapshot = await deps.loadSnapshot({
      documentId, claims: claimsFor(subscriber, documentId), accessClaims: accessFor(subscriber, documentId),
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
        documentId, claims: claimsFor(subscriber, documentId), accessClaims: accessFor(subscriber, documentId),
      });
      if (snapshot === null) {
        if ((await deps.isPinnedTree?.(documentId)) === true) {
          closeSubscriber(subscriber);
          return;
        }
        continue;
      }
      if (snapshot.scope === 'section') continue;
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

  function issueCursor(subscriber: Subscriber, deliveredEventSeq: number): string {
    return issueOpaqueSubscriptionCursor({
      subscriptionId: subscriber.recipientId,
      eventSeq: deliveredEventSeq,
      expiresAt: subscriber.recipientExpiry,
    });
  }

  function sendRecipient(subscriber: Subscriber, documentId: string, delivery: RecipientTreeDelivery, hash: string): boolean {
    const accepted = subscriber.send({type: 'recipient', documentId, delivery});
    if (!accepted) {
      closeSubscriber(subscriber);
      return false;
    }
    cursorProjections.set(delivery.cursor, {
      documentId, subscriptionId: subscriber.recipientId, hash, expiresAt: subscriber.recipientExpiry,
    });
    if (cursorProjections.size > 10_000) {
      const oldest = cursorProjections.oldestCursor();
      if (oldest !== undefined) cursorProjections.delete(oldest);
    }
    return true;
  }

  async function deliverRecipientSnapshot(subscriber: Subscriber, documentId: string, forceSnapshot: boolean): Promise<void> {
    if (subscriber.closed) return;
    if (subscriber.recipientFlushing.has(documentId)) {
      scheduleRecipient(subscriber, documentId, forceSnapshot);
      return;
    }
    subscriber.recipientFlushing.add(documentId);
    try {
      if (expired(subscriber) || !(await authorized(subscriber, documentId))) {
        closeSubscriber(subscriber);
        return;
      }
      const deliveredEventSeq = await deps.loadHeadEventSeq([documentId]);
      const snapshot = await currentRecipientSnapshot(subscriber, documentId);
      if (snapshot === null) {
        closeSubscriber(subscriber);
        return;
      }
      const hash = recipientProjectionHash(snapshot);
      const previous = subscriber.recipientReplay.get(documentId) ?? subscriber.recipientStates.get(documentId);
      subscriber.recipientReplay.delete(documentId);
      const pending = subscriber.recipientPending.get(documentId);
      // No pending evidence (e.g. an unknown reconnect gap) stays structural.
      const structural = pending?.structural ?? true;
      const pendingVersion = pending?.version;
      if (forceSnapshot || previous === undefined) {
        if (!sendRecipient(subscriber, documentId, {type: 'tree.snapshot', cursor: issueCursor(subscriber, deliveredEventSeq), snapshot}, hash)) return;
      } else if (previous !== hash) {
        const cursor = issueCursor(subscriber, deliveredEventSeq);
        const delivery: RecipientTreeDelivery = structural
          ? {type: 'tree.invalidated', cursor}
          : {type: 'tree.invalidated', cursor, labelOnly: true};
        if (!sendRecipient(subscriber, documentId, delivery, hash)) return;
      }
      // Consume only the rows observed before this delivery. A structural event
      // noted while the projection loaded must remain pending.
      if (
        pendingVersion !== undefined &&
        subscriber.recipientPending.get(documentId)?.version === pendingVersion
      ) {
        subscriber.recipientPending.delete(documentId);
      }
      // Hidden-only success is silent but still advances. Projection errors and
      // rejected transports leave the cursor untouched for an automatic retry.
      subscriber.recipientStates.set(documentId, hash);
      subscriber.lastEventSeq = Math.max(subscriber.lastEventSeq, deliveredEventSeq);
      subscriber.recipientReadSeq = Math.max(subscriber.recipientReadSeq, deliveredEventSeq);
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
        operationalError('TreeProjectionFailed','/api/events');
        scheduleRecipient(subscriber, documentId, fresh);
      });
    }, coalesceMs);
    timer.unref();
    subscriber.recipientTimers.set(documentId, timer);
  }

  function noteRecipientRow(subscriber: Subscriber, row: TreeEventRow): void {
    const labelOnly = row.event.type === 'tree.node.renamed' && row.event.labelOnly === true;
    const pending = subscriber.recipientPending.get(row.documentId);
    if (pending === undefined) {
      subscriber.recipientPending.set(row.documentId, {
        structural: !labelOnly,
        version: 1,
      });
      return;
    }
    // Any structural row in the coalescing window keeps the delivery
    // structural; only an all-label-only window may skip the remount.
    pending.structural = pending.structural || !labelOnly;
    pending.version += 1;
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
      documentIds: documents, afterEventSeq: subscriber.recipientReadSeq, limit: pageSize,
    });
    const seen = new Set<string>();
    for (const row of rows) {
      if (subscriber.closed || row.eventSeq <= subscriber.recipientReadSeq || !subscriber.documents.has(row.documentId)) continue;
      subscriber.recipientReadSeq = row.eventSeq;
      seen.add(row.documentId);
      noteRecipientRow(subscriber, row);
      scheduleRecipient(subscriber, row.documentId);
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
        documentId: row.documentId, claims: claimsFor(subscriber, row.documentId), accessClaims: accessFor(subscriber, row.documentId),
      });
      if (snapshot === null && (await deps.isPinnedTree?.(row.documentId)) === true) {
        closeSubscriber(subscriber);
        return;
      }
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
      operationalError('TreeProjectionFailed','/api/events');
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
      subscriber.recipientReadSeq = subscriber.lastEventSeq;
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
      subscriber.recipientReadSeq = cursor.eventSeq;
      const remembered = cursorProjections.get(subscriber.recipientCursor!);
      for (const documentId of subscriber.documents) {
        const snapshot = await currentRecipientSnapshot(subscriber, documentId);
        if (snapshot === null) {
          closeSubscriber(subscriber);
          return;
        }
        const current = recipientProjectionHash(snapshot);
        subscriber.recipientStates.set(documentId, current);
        const rememberedForDocument = remembered?.documentId === documentId && remembered.subscriptionId === subscriber.recipientId
          ? remembered.hash
          : undefined;
        if (rememberedForDocument === undefined) {
          await deliverRecipientSnapshot(subscriber, documentId, true);
          if (subscriber.closed) return;
        } else {
          subscriber.recipientReplay.set(documentId, rememberedForDocument);
          // Another document's forced refresh may advance the shared read-ahead
          // pointer past this document's lower events. Replay its remembered
          // projection independently instead of treating those events as read.
          scheduleRecipient(subscriber, documentId);
        }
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
          operationalError('TreeProjectionFailed','/api/events');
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
      const accessByDocument = input.accessByDocument ?? (input.access === undefined
        ? new Map<string, AccessClaims>()
        : new Map(documents.map((documentId) => [documentId, input.access!])));
      const expiryValues = documents
        .map((documentId) => accessByDocument.get(documentId)?.expiresAt)
        .filter((value): value is number => value !== undefined);
      const subscriber: Subscriber = {
        documents: new Set(documents), claims: input.claims,
        ...(input.access === undefined ? {} : {access: input.access}),
        accessByDocument,
        lastEventSeq: recipient ? 0 : input.lastEventSeq ?? await deps.loadHeadEventSeq(documents),
        recipientReadSeq: recipient ? 0 : input.lastEventSeq ?? await deps.loadHeadEventSeq(documents),
        send: input.send,
        ...(input.closeTransport === undefined ? {} : {closeTransport: input.closeTransport}),
        replaying, resetRequired: replaying && await loadRetentionFloor(documents) > (input.lastEventSeq ?? 0) + 1,
        flushing: false, dirty: false, closed: false, recipient,
        recipientId: recipientSubscriptionId({documents, access: input.access, accessByDocument}),
        recipientExpiry: expiryValues.length > 0 ? Math.min(...expiryValues) : recipientCursorExpiry(input.access),
        recipientCursor: recipient ? input.recipientCursor ?? null : null,
        recipientFresh: new Set(), recipientStates: new Map(), recipientReplay: new Map(),
        recipientPending: new Map(),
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
      if (targets.length === 0) return;
      // The bus is only a hint. Never advance any replay/read-ahead cursor
      // until this instance has verified the remote durable head itself.
      const durableHead = await deps.loadHeadEventSeq([notification.documentId]);
      if (durableHead < notification.eventSeq) {
        // A reset or lagging read replica may return an older head;
        // fail closed unless the referred event itself is durably readable.
        const verified = await deps.loadEvents({
          documentIds: [notification.documentId],
          afterEventSeq: notification.eventSeq - 1,
          limit: 1,
        });
        if (verified[0]?.eventSeq !== notification.eventSeq) {
          throw new Error('Tree notification is ahead of the durable event head');
        }
      }
      await Promise.all(targets.map((subscriber) => flush(subscriber)));
    },

    catchUp,
  };
  return hub;
}
