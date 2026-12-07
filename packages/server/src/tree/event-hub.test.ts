import {describe, expect, it, vi} from 'vitest';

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
  const hub = createTreeEventHub({
    bus,
    loadEvents,
    loadSnapshot: async ({documentId}) => snapshots[documentId] ?? null,
    loadHeadEventSeq: async (documentIds) =>
      options.head ??
      Math.max(
        0,
        ...rows
          .filter((item) => documentIds.includes(item.documentId))
          .map((item) => item.eventSeq),
      ),
    loadRetentionFloor: async () => options.floor ?? 0,
    catchUpIntervalMs: 60_000,
  });
  return {hub, bus, loadEvents, snapshots, rows};
}

async function collect(
  hub: ReturnType<typeof harness>['hub'],
  input: {
    documents: string[];
    lastEventSeq: number | null;
    send?: (message: TreeEventStreamMessage) => boolean;
  },
): Promise<TreeEventStreamMessage[]> {
  const messages: TreeEventStreamMessage[] = [];
  await hub.subscribe({
    documents: input.documents,
    claims: {role: 'viewer'},
    lastEventSeq: input.lastEventSeq,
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

  it('sends tree.changed for a live event naming a hidden node', async () => {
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
    });

    rows.push(row(1, DOC_A, 2, hiddenEvent));
    await hub.handleNotification({
      documentId: DOC_A,
      eventSeq: 1,
      treeVersion: 2,
    });

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'event',
      eventSeq: 1,
      documentId: DOC_A,
      treeVersion: 2,
      event: {type: 'tree.changed', treeVersion: 2},
    });
    const wire = JSON.stringify(messages);
    expect(wire).not.toContain(HIDDEN_A);
    expect(wire).not.toContain('"position":42');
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
});
