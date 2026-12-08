import {describe, expect, it, vi} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {
  createTreeEventHub,
  type TreeEventRow,
  type TreeEventStreamMessage,
} from './event-hub.js';
import type {TreeEvent, TreeSnapshot} from './types.js';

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
  snapshotGate?: Promise<void>;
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
    if (options.snapshotGate !== undefined) {
      await options.snapshotGate;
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
