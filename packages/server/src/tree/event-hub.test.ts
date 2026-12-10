import {describe, expect, it, vi} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {
  createTreeEventHub,
  type TreeEventRow,
  type TreeEventStreamMessage,
} from './event-hub.js';
import type {TreeEvent, TreeSnapshot} from './types.js';
import {
  createRecipientCursorStore,
  parseOpaqueSubscriptionCursor,
  recipientSubscriptionId,
  type RecipientCursorStore,
} from './recipient-events.js';

const DOC_A = '11111111-1111-4111-8111-111111111111';
const DOC_B = '22222222-2222-4222-8222-222222222222';
const ROOT_A = 'node-a-root';
const CHILD_A = 'node-a-child';
const HIDDEN_A = 'node-a-hidden';
const ROOT_B = 'node-b-root';
const CHILD_B = 'node-b-child';
const AT = '2026-12-08T00:00:00.000Z';

function snapshot(
  documentId: string,
  treeVersion: number,
  ids: string[],
): TreeSnapshot {
  return {
    documentId,
    treeVersion,
    rootId: ids[0] ?? null,
    nodes: ids.map((id, position) => ({
      id,
      parentId: position === 0 ? null : ids[0]!,
      position,
      kind: 'section',
      label: id,
      contentDocumentId: `content-${id}`,
    })),
  };
}

function moved(
  treeVersion: number,
  nodeId: string,
  position: number,
): TreeEvent {
  return {
    type: 'tree.node.moved',
    treeVersion,
    nodeId,
    parentId: ROOT_A,
    position,
    at: AT,
  };
}

function renamed(
  treeVersion: number,
  nodeId: string,
  label: string,
  labelOnly = false,
): TreeEvent {
  return {
    type: 'tree.node.renamed',
    treeVersion,
    nodeId,
    parentId: ROOT_A,
    position: 1,
    label,
    ...(labelOnly ? {labelOnly: true as const} : {}),
    at: AT,
  };
}

function row(
  eventSeq: number,
  documentId: string,
  treeVersion: number,
  event: TreeEvent,
): TreeEventRow {
  return {eventSeq, documentId, treeVersion, event};
}

type HarnessOptions = {
  rows: TreeEventRow[];
  snapshots?: Record<string, TreeSnapshot>;
  head?: number;
  floor?: number;
  authorizeDocument?: (input: {
    documentId: string;
    access: AccessClaims;
  }) => Promise<boolean>;
  snapshotGate?: Promise<void> | {current: Promise<void> | null};
  snapshotErrors?: {remaining: number};
  recipientCursorStore?: RecipientCursorStore;
};

function harness(options: HarnessOptions) {
  const rows = options.rows;
  const snapshots = options.snapshots ?? {
    [DOC_A]: snapshot(DOC_A, 1, [ROOT_A, CHILD_A]),
    [DOC_B]: snapshot(DOC_B, 1, [ROOT_B, CHILD_B]),
  };
  const bus = new MemoryTreeEventBus();
  const loadEvents = vi.fn(
    async (input: {
      documentIds: string[];
      afterEventSeq: number;
      limit: number;
    }) =>
      rows
        .filter((item) => item.eventSeq > input.afterEventSeq)
        .slice(0, input.limit),
  );
  const loadSnapshot = vi.fn(async ({documentId}: {documentId: string}) => {
    const gate = typeof options.snapshotGate === 'object' && options.snapshotGate !== null && 'current' in options.snapshotGate
      ? options.snapshotGate.current
      : options.snapshotGate;
    if (gate !== null && gate !== undefined) await gate;
    if (options.snapshotErrors !== undefined && options.snapshotErrors.remaining > 0) {
      options.snapshotErrors.remaining -= 1;
      throw new Error('injected projection failure');
    }
    return snapshots[documentId] ?? null;
  });
  const hub = createTreeEventHub({
    bus,
    loadEvents,
    loadSnapshot,
    loadHeadEventSeq: async (documentIds) =>
      options.head ??
      Math.max(
        0,
        ...rows
          .filter((item) => documentIds.includes(item.documentId))
          .map((item) => item.eventSeq),
      ),
    loadRetentionFloor: async () => options.floor ?? 0,
    authorizeDocument: options.authorizeDocument,
    recipientCursorStore: options.recipientCursorStore,
    catchUpIntervalMs: 60_000,
  });
  return {hub, bus, loadEvents, loadSnapshot, snapshots, rows};
}

const ACCESS: AccessClaims = {
  actor: {id: 'actor-1', name: 'Viewer'},
  bucket: 'default',
  prefix: '',
  role: 'owner',
};

async function collect(
  hub: ReturnType<typeof harness>['hub'],
  input: {
    documents: string[];
    lastEventSeq: number | null;
    recipientCursor?: string | null;
    access?: AccessClaims;
    closeTransport?: () => void;
    send?: (message: TreeEventStreamMessage) => boolean;
  },
): Promise<TreeEventStreamMessage[]> {
  const messages: TreeEventStreamMessage[] = [];
  const access = input.access ?? ACCESS;
  await hub.subscribe({
    documents: input.documents,
    access,
    claims: {role: access.role},
    lastEventSeq: input.lastEventSeq,
    recipientCursor: input.recipientCursor ?? null,
    closeTransport: input.closeTransport,
    send: (message) => {
      messages.push(message);
      return input.send?.(message) ?? true;
    },
  });
  return messages;
}

describe('createTreeEventHub', () => {
  it('replays only events after the cursor for subscribed documents', async () => {
    const {hub} = harness({
      rows: [
        row(1, DOC_A, 2, moved(2, CHILD_A, 1)),
        row(2, DOC_B, 2, moved(2, CHILD_B, 1)),
        row(3, DOC_A, 3, moved(3, CHILD_A, 0)),
      ],
    });

    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: 0,
    });

    expect(messages.map((message) => message.eventSeq)).toEqual([1, 3]);
    expect(messages.map((message) => message.documentId)).toEqual([
      DOC_A,
      DOC_A,
    ]);
    expect(JSON.stringify(messages)).not.toContain(DOC_B);
    await hub.stop();
  });

  it('treats a null cursor as a new tab and replays nothing', async () => {
    const {hub} = harness({
      rows: [row(1, DOC_A, 2, moved(2, CHILD_A, 1))],
    });

    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: null,
    });

    expect(messages).toEqual([]);
    await hub.stop();
  });

  it('stays silent for a live event naming only a hidden node', async () => {
    const hiddenEvent: TreeEvent = {
      type: 'tree.node.moved',
      treeVersion: 2,
      nodeId: HIDDEN_A,
      parentId: ROOT_A,
      position: 42,
      at: AT,
    };
    const {hub, rows} = harness({
      rows: [],
      snapshots: {[DOC_A]: snapshot(DOC_A, 2, [ROOT_A, CHILD_A])},
    });
    await hub.start();
    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: null,
      access: {...ACCESS, role: 'viewer'},
    });

    rows.push(row(1, DOC_A, 2, hiddenEvent));
    await hub.handleNotification({
      documentId: DOC_A,
      eventSeq: 1,
      treeVersion: 2,
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(messages).toEqual([]);
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain(HIDDEN_A);
    expect(wire).not.toContain('"position":42');
    await hub.stop();
  });

  it('delivers detailed restores to owners and only invalidations to recipients', async () => {
    const restoredEvent: TreeEvent = {
      type: 'tree.restored',
      treeVersion: 5,
      restoredFrom: 2,
      at: AT,
    };
    const {hub, rows, snapshots} = harness({
      rows: [],
      snapshots: {[DOC_A]: snapshot(DOC_A, 5, [ROOT_A, CHILD_A])},
    });
    await hub.start();
    const ownerMessages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: null,
      access: {...ACCESS, role: 'owner'},
    });
    const viewerMessages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: null,
      access: {...ACCESS, role: 'viewer'},
    });

    snapshots[DOC_A] = snapshot(DOC_A, 5, [ROOT_A]);
    rows.push(row(1, DOC_A, 5, restoredEvent));
    await hub.handleNotification({
      documentId: DOC_A,
      eventSeq: 1,
      treeVersion: 5,
    });

    expect(ownerMessages).toHaveLength(1);
    expect(ownerMessages[0]).toMatchObject({
      type: 'event',
      eventSeq: 1,
      documentId: DOC_A,
      treeVersion: 5,
      event: {type: 'tree.restored', treeVersion: 5, restoredFrom: 2},
    });

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(viewerMessages).toHaveLength(1);
    expect(viewerMessages[0]).toMatchObject({
      type: 'recipient', documentId: DOC_A,
      delivery: {type: 'tree.invalidated'},
    });
    const wire = JSON.stringify(viewerMessages);
    expect(wire).not.toContain('restoredFrom');
    expect(wire).not.toContain('tree.restored');
    await hub.stop();
  });

  it('marks a recipient invalidation label-only for a lone label-only rename', async () => {
    const {hub, rows, snapshots} = harness({rows: []});
    const messages = await collect(hub, {
      documents: [DOC_A], lastEventSeq: null, access: {...ACCESS, role: 'viewer'},
    });
    const base = snapshot(DOC_A, 2, [ROOT_A, CHILD_A]);
    snapshots[DOC_A] = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === CHILD_A ? {...node, label: 'Renamed child'} : node,
      ),
    } as TreeSnapshot;
    rows.push(row(1, DOC_A, 2, renamed(2, CHILD_A, 'Renamed child', true)));
    await hub.handleNotification({documentId: DOC_A, eventSeq: 1, treeVersion: 2});
    await new Promise((resolve) => setTimeout(resolve, 350));

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'recipient', documentId: DOC_A,
      delivery: {type: 'tree.invalidated', labelOnly: true},
    });
    await hub.stop();
  });

  it('keeps a recipient invalidation structural for a moved row', async () => {
    const {hub, rows, snapshots} = harness({rows: []});
    const messages = await collect(hub, {
      documents: [DOC_A], lastEventSeq: null, access: {...ACCESS, role: 'viewer'},
    });
    snapshots[DOC_A] = snapshot(DOC_A, 2, [ROOT_A]);
    rows.push(row(1, DOC_A, 2, moved(2, CHILD_A, 0)));
    await hub.handleNotification({documentId: DOC_A, eventSeq: 1, treeVersion: 2});
    await new Promise((resolve) => setTimeout(resolve, 350));

    expect(messages).toHaveLength(1);
    const delivery = messages[0]?.type === 'recipient' ? messages[0].delivery : null;
    expect(delivery).toMatchObject({type: 'tree.invalidated'});
    expect(delivery).not.toHaveProperty('labelOnly');
    await hub.stop();
  });

  it('keeps a batched label-only rename and structural move structural', async () => {
    const {hub, rows, snapshots} = harness({rows: []});
    const messages = await collect(hub, {
      documents: [DOC_A], lastEventSeq: null, access: {...ACCESS, role: 'viewer'},
    });
    const base = snapshot(DOC_A, 3, [ROOT_A]);
    snapshots[DOC_A] = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === ROOT_A ? {...node, label: 'Renamed root'} : node,
      ),
    } as TreeSnapshot;
    rows.push(
      row(1, DOC_A, 2, renamed(2, CHILD_A, 'Renamed child', true)),
      row(2, DOC_A, 3, moved(3, CHILD_A, 0)),
    );
    await hub.handleNotification({documentId: DOC_A, eventSeq: 2, treeVersion: 3});
    await new Promise((resolve) => setTimeout(resolve, 350));

    expect(messages).toHaveLength(1);
    const delivery = messages[0]?.type === 'recipient' ? messages[0].delivery : null;
    expect(delivery).toMatchObject({type: 'tree.invalidated'});
    expect(delivery).not.toHaveProperty('labelOnly');
    await hub.stop();
  });

  it('filters restore metadata from non-owner replay', async () => {
    const restoredEvent: TreeEvent = {
      type: 'tree.restored',
      treeVersion: 5,
      restoredFrom: 2,
      at: AT,
    };
    const {hub} = harness({
      rows: [row(1, DOC_A, 5, restoredEvent)],
      snapshots: {[DOC_A]: snapshot(DOC_A, 5, [ROOT_A, CHILD_A])},
    });

    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: null,
      recipientCursor: 'unknown-cursor',
      access: {...ACCESS, role: 'viewer'},
    });

    expect(messages).toHaveLength(1);
    const message = messages[0]!;
    expect(message.type).toBe('recipient');
    if (message.type === 'recipient') expect(message.delivery.type).toBe('tree.snapshot');
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain('restoredFrom');
    expect(wire).not.toContain('tree.restored');
    await hub.stop();
  });

  it('sends tree.reset when the cursor is older than retention', async () => {
    const {hub, loadEvents} = harness({
      rows: [row(10, DOC_A, 4, moved(4, CHILD_A, 1))],
      head: 12,
      floor: 10,
      snapshots: {
        [DOC_A]: snapshot(DOC_A, 4, [ROOT_A, CHILD_A]),
        [DOC_B]: snapshot(DOC_B, 2, [ROOT_B, CHILD_B]),
      },
    });

    const messages = await collect(hub, {
      documents: [DOC_A, DOC_B],
      lastEventSeq: 3,
    });

    expect(loadEvents).not.toHaveBeenCalled();
    expect(messages).toHaveLength(2);
    expect(messages.map((message) => message.type)).toEqual(['reset', 'reset']);
    expect(messages.map((message) => message.documentId)).toEqual([
      DOC_A,
      DOC_B,
    ]);
    expect(messages.map((message) => message.eventSeq)).toEqual([12, 12]);
    for (const message of messages) {
      if (message.type === 'reset') {
        expect(message.snapshot.documentId).toBe(message.documentId);
      }
    }
    await hub.stop();
  });

  it('does not drop an event that arrives during replay', async () => {
    const first = row(1, DOC_A, 2, moved(2, CHILD_A, 1));
    const second = row(2, DOC_A, 3, moved(3, CHILD_A, 0));
    const {hub, bus, rows} = harness({rows: [first]});
    await hub.start();
    let published = false;

    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: 0,
      send: (message) => {
        if (!published && message.eventSeq === 1) {
          published = true;
          rows.push(second);
          void bus.publish({
            documentId: DOC_A,
            eventSeq: 2,
            treeVersion: 3,
          });
        }
        return true;
      },
    });

    expect(messages.map((message) => message.eventSeq)).toEqual([1, 2]);
    await hub.stop();
  });

  it('projects a visible move around hidden siblings', async () => {
    const {hub} = harness({
      rows: [row(1, DOC_A, 2, moved(2, CHILD_A, 5))],
      snapshots: {
        [DOC_A]: snapshot(DOC_A, 2, [ROOT_A, CHILD_A]),
      },
    });

    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: 0,
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'event',
      event: {
        type: 'tree.node.moved',
        nodeId: CHILD_A,
        parentId: ROOT_A,
        position: 1,
      },
    });
    expect(JSON.stringify(messages)).not.toContain('"position":5');
    await hub.stop();
  });

  it('closes the transport when the access token has expired', async () => {
    const {hub} = harness({rows: [row(1, DOC_A, 2, moved(2, CHILD_A, 0))]});
    const closeTransport = vi.fn();
    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: 0,
      access: {...ACCESS, expiresAt: Date.now() - 1},
      closeTransport,
    });

    expect(messages).toEqual([]);
    expect(closeTransport).toHaveBeenCalledTimes(1);
    await hub.stop();
  });

  it('closes the transport when a document is no longer authorized', async () => {
    const {hub} = harness({
      rows: [row(1, DOC_A, 2, moved(2, CHILD_A, 0))],
      authorizeDocument: async () => false,
    });
    const closeTransport = vi.fn();
    const messages = await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: 0,
      closeTransport,
    });

    expect(messages).toEqual([]);
    expect(closeTransport).toHaveBeenCalledTimes(1);
    await hub.stop();
  });

  it('serializes a retention reset ahead of live events', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const {hub, rows} = harness({
      rows: [row(1, DOC_A, 2, moved(2, CHILD_A, 0))],
      head: 1,
      floor: 10,
      snapshots: {[DOC_A]: snapshot(DOC_A, 2, [ROOT_A, CHILD_A])},
      snapshotGate: gate,
    });

    const collected = collect(hub, {
      documents: [DOC_A],
      lastEventSeq: 3,
    });
    // Let subscribe read the head and enter the gated reset snapshot load.
    await new Promise((resolve) => setTimeout(resolve, 0));
    rows.push(row(2, DOC_A, 3, moved(3, CHILD_A, 1)));
    await hub.handleNotification({
      documentId: DOC_A,
      eventSeq: 2,
      treeVersion: 3,
    });
    release();

    const messages = await collected;
    expect(messages.map((message) => message.type)).toEqual(['reset', 'event']);
    expect(messages.map((message) => message.eventSeq)).toEqual([1, 2]);
    await hub.stop();
  });

  it('sends a fresh snapshot for a valid cursor whose projection cache is missing', async () => {
    const first = harness({rows: []});
    const initial = await collect(first.hub, {
      documents: [DOC_A], lastEventSeq: null, recipientCursor: 'unknown-cursor', access: {...ACCESS, role: 'viewer'},
    });
    expect(initial).toHaveLength(1);
    if (initial[0]?.type !== 'recipient') throw new Error('Expected initial recipient snapshot');
    const cursor = initial[0].delivery.cursor;
    await first.hub.stop();

    const second = harness({rows: []});
    const reconnected = await collect(second.hub, {
      documents: [DOC_A], lastEventSeq: null, recipientCursor: cursor, access: {...ACCESS, role: 'viewer'},
    });
    expect(reconnected).toHaveLength(1);
    expect(reconnected[0]).toMatchObject({type: 'recipient', delivery: {type: 'tree.snapshot'}});
    await second.hub.stop();
  });

  it('uses each document’s own access claims for recipient projections', async () => {
    const bus = new MemoryTreeEventBus();
    const accessA: AccessClaims = {...ACCESS, actor: {id: 'viewer-A', name: 'Viewer A'}, role: 'viewer'};
    const accessB: AccessClaims = {...ACCESS, actor: {id: 'viewer-B', name: 'Viewer B'}, role: 'viewer'};
    const snapshots: Array<{documentId: string; actor?: string}> = [];
    const messages: TreeEventStreamMessage[] = [];
    const hub = createTreeEventHub({
      bus,
      loadEvents: async () => [],
      loadHeadEventSeq: async () => 0,
      loadSnapshot: async (input) => {
        snapshots.push({documentId: input.documentId, actor: input.accessClaims?.actor.id});
        return snapshot(input.documentId, 1, input.documentId === DOC_A ? [ROOT_A] : [ROOT_B]);
      },
    });
    await hub.subscribe({
      documents: [DOC_A, DOC_B], claims: {role: 'viewer'}, access: accessA,
      accessByDocument: new Map([[DOC_A, accessA], [DOC_B, accessB]]),
      lastEventSeq: null, recipientCursor: 'unknown',
      send: (message) => { messages.push(message); return true; },
    });
    expect(snapshots).toEqual([
      {documentId: DOC_A, actor: 'viewer-A'}, {documentId: DOC_B, actor: 'viewer-B'},
    ]);
    expect(JSON.stringify(messages)).toContain(ROOT_A);
    expect(JSON.stringify(messages)).toContain(ROOT_B);
    await hub.stop();
  });

  it('retries and delivers a visible invalidation after a projection failure', async () => {
    const errors = {remaining: 0};
    const {hub, rows, snapshots} = harness({rows: [], snapshotErrors: errors});
    const messages = await collect(hub, {documents: [DOC_A], lastEventSeq: null, access: {...ACCESS, role: 'viewer'}});
    snapshots[DOC_A] = snapshot(DOC_A, 2, [ROOT_A]);
    errors.remaining = 1;
    rows.push(row(1, DOC_A, 2, moved(2, CHILD_A, 0)));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await hub.handleNotification({documentId: DOC_A, eventSeq: 1, treeVersion: 2});
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({type: 'recipient', delivery: {type: 'tree.invalidated'}});
    log.mockRestore();
    await hub.stop();
  });

  it('reschedules a projection when a timer fires during an earlier flush lock', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const gateState: {current: Promise<void> | null} = {current: null};
    const errors = {remaining: 0};
    const {hub, rows, snapshots} = harness({rows: [], snapshotGate: gateState, snapshotErrors: errors});
    const messages = await collect(hub, {documents: [DOC_A], lastEventSeq: null, access: {...ACCESS, role: 'viewer'}});
    snapshots[DOC_A] = snapshot(DOC_A, 2, [ROOT_A]);
    gateState.current = gate;
    rows.push(row(1, DOC_A, 2, moved(2, CHILD_A, 0)));
    await hub.handleNotification({documentId: DOC_A, eventSeq: 1, treeVersion: 2});
    await new Promise((resolve) => setTimeout(resolve, 300));
    snapshots[DOC_A] = snapshot(DOC_A, 3, [ROOT_A, CHILD_A, 'node-retry-visible']);
    errors.remaining = 1;
    rows.push(row(2, DOC_A, 3, moved(3, CHILD_A, 1)));
    await hub.handleNotification({documentId: DOC_A, eventSeq: 2, treeVersion: 3});
    await new Promise((resolve) => setTimeout(resolve, 300));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    release();
    await new Promise((resolve) => setTimeout(resolve, 750));
    expect(messages.some((message) => message.type === 'recipient' && message.delivery.type === 'tree.invalidated')).toBe(true);
    log.mockRestore();
    await hub.stop();
  });

  it('does not reread full event pages while projections are pending', async () => {
    const bus = new MemoryTreeEventBus();
    const events: TreeEventRow[] = [];
    const snapshots = {current: snapshot(DOC_A, 1, [ROOT_A])};
    const after: number[] = [];
    const messages: TreeEventStreamMessage[] = [];
    const hub = createTreeEventHub({
      bus, pageSize: 1,
      loadEvents: async (input) => {
        if (after.at(-1) === input.afterEventSeq) throw new Error('duplicate full-page read');
        after.push(input.afterEventSeq);
        return events.filter((event) => event.eventSeq > input.afterEventSeq).slice(0, 1);
      },
      loadHeadEventSeq: async () => events.at(-1)?.eventSeq ?? 0,
      loadSnapshot: async () => snapshots.current,
    });
    await hub.subscribe({
      documents: [DOC_A], claims: {role: 'viewer'}, access: {...ACCESS, role: 'viewer'},
      lastEventSeq: null, send: (message) => { messages.push(message); return true; },
    });
    events.push(row(1, DOC_A, 2, moved(2, CHILD_A, 0)), row(2, DOC_A, 3, moved(3, CHILD_A, 0)));
    snapshots.current = snapshot(DOC_A, 3, [ROOT_A, CHILD_A]);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await hub.handleNotification({documentId: DOC_A, eventSeq: 2, treeVersion: 3});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(log).not.toHaveBeenCalled();
    expect(after).toEqual([0, 1, 2]);
    expect(messages).toHaveLength(1);
    log.mockRestore();
    await hub.stop();
  });

  it('purges replay evidence at token expiry after the subscriber disconnects', async () => {
    vi.useFakeTimers();
    const store = createRecipientCursorStore();
    const expiresAt = Date.now() + 100;
    try {
      const {hub} = harness({rows: [], recipientCursorStore: store});
      const messages: TreeEventStreamMessage[] = [];
      const subscription = await hub.subscribe({
        documents: [DOC_A], claims: {role: 'viewer'},
        access: {...ACCESS, role: 'viewer', expiresAt},
        lastEventSeq: null, recipientCursor: 'unknown',
        send: (message) => { messages.push(message); return true; },
      });
      expect(messages).toHaveLength(1);
      if (messages[0]?.type !== 'recipient') throw new Error('Expected cursor snapshot');
      const cursor = messages[0].delivery.cursor;
      expect(store.get(cursor)?.documentId).toBe(DOC_A);
      subscription.close();
      await vi.advanceTimersByTimeAsync(101);
      expect(store.get(cursor)).toBeUndefined();
      await hub.stop();
    } finally {
      store.clear();
      vi.useRealTimers();
    }
  });

  it('emits a recipient cursor at the sequence of the delivery that carries it', async () => {
    const access = {...ACCESS, role: 'viewer' as const};
    const {hub, rows, snapshots} = harness({rows: []});
    const messages = await collect(hub, {
      documents: [DOC_A], lastEventSeq: null, access,
    });
    snapshots[DOC_A] = snapshot(DOC_A, 2, [ROOT_A]);
    rows.push(row(7, DOC_A, 2, moved(2, CHILD_A, 0)));
    await hub.handleNotification({documentId: DOC_A, eventSeq: 7, treeVersion: 2});
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(messages).toHaveLength(1);
    if (messages[0]?.type !== 'recipient') throw new Error('Expected recipient invalidation');
    const parsed = parseOpaqueSubscriptionCursor(messages[0].delivery.cursor, {
      subscriptionId: recipientSubscriptionId({
        documents: [DOC_A], access, accessByDocument: new Map([[DOC_A, access]]),
      }),
    });
    expect(parsed?.eventSeq).toBe(7);
    await hub.stop();
  });

  it('retains lower-sequence remembered-document replay when another document force-refreshes', async () => {
    const store = createRecipientCursorStore();
    const access = {...ACCESS, role: 'viewer' as const};
    try {
      const first = harness({rows: [], recipientCursorStore: store});
      const initial = await collect(first.hub, {
        documents: [DOC_A, DOC_B], lastEventSeq: null, recipientCursor: 'unknown', access,
      });
      const initialA = initial.find((message) => message.documentId === DOC_A);
      if (initialA?.type !== 'recipient') throw new Error('Expected initial DOC_A cursor');
      const cursor = initialA.delivery.cursor;
      await first.hub.stop();

      const second = harness({
        rows: [row(1, DOC_A, 2, moved(2, CHILD_A, 0)), row(2, DOC_B, 2, moved(2, CHILD_B, 0))],
        snapshots: {
          [DOC_A]: snapshot(DOC_A, 2, [ROOT_A]),
          [DOC_B]: snapshot(DOC_B, 2, [ROOT_B, CHILD_B]),
        },
        recipientCursorStore: store,
      });
      const reconnected = await collect(second.hub, {
        documents: [DOC_A, DOC_B], lastEventSeq: null, recipientCursor: cursor, access,
      });
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(reconnected).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: 'recipient', documentId: DOC_A,
          delivery: expect.objectContaining({type: 'tree.invalidated'}),
        }),
        expect.objectContaining({
          type: 'recipient', documentId: DOC_B,
          delivery: expect.objectContaining({type: 'tree.snapshot'}),
        }),
      ]));
      await second.hub.stop();
    } finally {
      store.clear();
    }
  });

  it('ends subscriber transports during hub shutdown', async () => {
    const {hub} = harness({rows: []});
    const closeTransport = vi.fn();
    await collect(hub, {
      documents: [DOC_A],
      lastEventSeq: null,
      closeTransport,
    });

    await hub.stop();

    expect(closeTransport).toHaveBeenCalledTimes(1);
  });
});
