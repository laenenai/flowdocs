import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  createTreeRoomInvalidator,
  type TreeRoomInvalidator,
} from './connection-invalidator.js';

const SECOND = 1_000;
const TOKEN_CAP = 15 * 60 * SECOND;

type Harness = ReturnType<typeof makeHarness>;

function makeHarness(options: {
  heads?: Record<string, number>;
  rooms?: Record<string, string[]>;
} = {}) {
  let now = 1_000_000;
  const heads = new Map(Object.entries(options.heads ?? {}));
  const rooms = new Map(Object.entries(options.rooms ?? {}));
  const closedDocuments: string[] = [];
  const closedConnections: string[] = [];
  const invalidator = createTreeRoomInvalidator({
    closeConnections: (documentId) => closedDocuments.push(documentId),
    closeConnection: (connectionId, documentId) => {
      closedConnections.push(`${connectionId}:${documentId}`);
    },
    listTreeContentDocumentIds: async (treeId) => [...(rooms.get(treeId) ?? [])],
    loadTreeEventHead: async (treeId) => heads.get(treeId) ?? 0,
    now: () => now,
    reconciliationMs: 30 * SECOND,
  });
  return {
    invalidator,
    heads,
    rooms,
    closedDocuments,
    closedConnections,
    now: () => now,
    setNow(value: number) { now = value; },
    async advance(ms: number) {
      now += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
}

function admit(
  harness: Harness,
  input: {connectionId: string; documentId?: string; treeId?: string; expiresAt?: number; eventSeq?: number},
) {
  harness.invalidator.trackAdmission({
    treeId: input.treeId ?? '',
    documentId: input.documentId ?? input.connectionId,
    connectionId: input.connectionId,
    expiresAt: input.expiresAt ?? harness.now() + 60 * SECOND,
    eventSeq: input.eventSeq ?? 0,
  });
}

describe('tree room connection invalidator', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes ordinary and tree connections independently at min(token exp, admission + 15 minutes)', async () => {
    const ordinary = makeHarness();
    const tree = makeHarness();
    admit(ordinary, {connectionId: 'ordinary-short', expiresAt: ordinary.now() + SECOND});
    admit(ordinary, {connectionId: 'ordinary-long', expiresAt: ordinary.now() + TOKEN_CAP + SECOND});
    admit(tree, {connectionId: 'tree-long', treeId: 'tree-a', eventSeq: 7, expiresAt: tree.now() + TOKEN_CAP + SECOND});
    admit(tree, {connectionId: 'tree-other', treeId: 'tree-b', eventSeq: 2, expiresAt: tree.now() + 2 * SECOND});

    await ordinary.advance(SECOND);
    harnessesClose(ordinary, ['ordinary-short']);

    await tree.advance(2 * SECOND);
    harnessesClose(tree, ['tree-other']);
  });

  it('releasing an earlier connection leaves a later connection operational until its own deadline', async () => {
    const harness = makeHarness();
    admit(harness, {connectionId: 'earlier', expiresAt: harness.now() + TOKEN_CAP + 60 * SECOND});
    await harness.advance(SECOND);
    admit(harness, {connectionId: 'later', expiresAt: harness.now() + TOKEN_CAP + 60 * SECOND});

    await harness.advance(TOKEN_CAP - 2 * SECOND);
    harness.invalidator.releaseConnection('earlier');
    await harness.advance(SECOND);
    expect(harness.closedConnections).toEqual([]);
    expect(() => harness.invalidator.assertUpdateAllowed('later', 'later', harness.now())).not.toThrow();

    await harness.advance(SECOND);
    harnessesClose(harness, ['later']);
    expect(() => harness.invalidator.assertUpdateAllowed('later', 'later', harness.now())).toThrow(/expired|closed/i);
  });

  it('allows a post-disconnect store but still refuses a stale tree generation', async () => {
    const harness = makeHarness({heads: {'tree-a': 7}});
    admit(harness, {
      connectionId: 'viewer',
      documentId: 'content-a',
      treeId: 'tree-a',
      eventSeq: 7,
      expiresAt: harness.now() + TOKEN_CAP,
    });
    harness.invalidator.releaseConnection('viewer');

    expect(() => harness.invalidator.assertUpdateAllowed('viewer', 'content-a')).toThrow(/expired|closed/i);
    expect(() => harness.invalidator.assertStoreAllowed('tree-a', 7)).not.toThrow();

    harness.heads.set('tree-a', 8);
    await harness.invalidator.invalidateTree('tree-a', 8);
    expect(() => harness.invalidator.assertStoreAllowed('tree-a', 7)).toThrow(/generation|revoked|closed/i);
  });

  it('verifies the durable head and closes current plus retained rooms before fencing late updates', async () => {
    const harness = makeHarness({
      heads: {'tree-a': 10},
      rooms: {'tree-a': ['current-content', 'retained-content']},
    });
    admit(harness, {connectionId: 'late', documentId: 'current-content', treeId: 'tree-a', eventSeq: 9, expiresAt: harness.now() + 900_000});
    harness.rooms.set('tree-a', ['current-content', 'retained-content']);

    await harness.invalidator.invalidateTree('tree-a', 10);

    expect(harness.closedDocuments).toEqual(['current-content', 'retained-content']);
    expect(() => harness.invalidator.assertUpdateAllowed('late', 'current-content')).toThrow(/generation|revoked|closed/i);
  });

  it('pauses admission and closes rooms when a bus hint is ahead of durable truth, then reconciles', async () => {
    const harness = makeHarness({
      heads: {'tree-a': 4},
      rooms: {'tree-a': ['content-a']},
    });
    admit(harness, {connectionId: 'writer', documentId: 'content-a', treeId: 'tree-a', eventSeq: 4});

    await expect(harness.invalidator.invalidateTree('tree-a', 5)).rejects.toThrow(/durable|head|generation/i);
    expect(harness.closedDocuments).toContain('content-a');
    expect(() => harness.invalidator.assertUpdateAllowed('writer', 'content-a')).toThrow(/paused|closed|generation/i);
    expect(() => admit(harness, {connectionId: 'new', treeId: 'tree-a', eventSeq: 4})).toThrow(/paused/i);

    harness.heads.set('tree-a', 5);
    await harness.invalidator.reconcileNow();
    expect(() => admit(harness, {connectionId: 'fresh', treeId: 'tree-a', eventSeq: 5})).not.toThrow();
  });

  it('closes tree rooms immediately on a dropped wake-up channel and recovers within the configured sweep', async () => {
    const harness = makeHarness({
      heads: {'tree-a': 8, 'tree-b': 3},
      rooms: {'tree-a': ['content-a'], 'tree-b': ['content-b']},
    });
    admit(harness, {connectionId: 'a', documentId: 'content-a', treeId: 'tree-a', eventSeq: 8});
    admit(harness, {connectionId: 'b', documentId: 'content-b', treeId: 'tree-b', eventSeq: 3});

    harness.invalidator.setBusHealthy(false);
    expect(harness.closedDocuments).toEqual(expect.arrayContaining(['content-a', 'content-b']));
    harness.heads.set('tree-a', 9);
    await harness.advance(30 * SECOND);
    expect(harness.rooms.get('tree-a')).toEqual(['content-a']);
    expect(() => admit(harness, {connectionId: 'replacement', treeId: 'tree-a', eventSeq: 9})).not.toThrow();
  });

  it('runs a real reconciliation after an initially empty startup pass', async () => {
    const harness = makeHarness({heads: {'tree-a': 1}, rooms: {'tree-a': ['content-a']}});
    await harness.invalidator.reconcileNow();
    admit(harness, {connectionId: 'initial', treeId: 'tree-a', documentId: 'content-a', eventSeq: 1});

    harness.invalidator.setBusHealthy(false);
    await harness.invalidator.reconcileNow();

    expect(() => admit(harness, {connectionId: 'after-reconnect', treeId: 'tree-a', eventSeq: 1})).not.toThrow();
  });

  it('fails closed when reconciliation cannot read the database', async () => {
    let fail = false;
    const closed: string[] = [];
    let now = 0;
    const invalidator: TreeRoomInvalidator = createTreeRoomInvalidator({
      closeConnections: (id) => closed.push(id),
      listTreeContentDocumentIds: async () => ['content'],
      loadTreeEventHead: async () => {
        if (fail) throw new Error('database unavailable');
        return 1;
      },
      now: () => now,
      reconciliationMs: 10,
    });
    invalidator.trackAdmission({treeId: 'tree', documentId: 'content', connectionId: 'conn', expiresAt: 100_000, eventSeq: 1});
    fail = true;
    now = 10;
    await vi.advanceTimersByTimeAsync(10);
    expect(closed).toContain('content');
    expect(() => invalidator.assertUpdateAllowed('conn', 'content')).toThrow(/paused|closed|generation/i);
    invalidator.close();
  });

  it('keeps two documents on one socket independent', async () => {
    const harness = makeHarness();
    admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + 2 * SECOND});
    admit(harness, {connectionId: 'socket-1', documentId: 'content-b', expiresAt: harness.now() + 5 * SECOND});

    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-a', harness.now())).not.toThrow();
    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).not.toThrow();

    await harness.advance(2 * SECOND);
    expect(harness.closedConnections).toEqual(['socket-1:content-a']);
    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).not.toThrow();
    expect(harness.closedDocuments).toEqual([]);

    await harness.advance(3 * SECOND);
    expect(harness.closedConnections).toEqual(['socket-1:content-a', 'socket-1:content-b']);
  });

  it('releases one document without dropping another document on the same socket', () => {
    const harness = makeHarness();
    admit(harness, {connectionId: 'socket-1', documentId: 'content-a'});
    admit(harness, {connectionId: 'socket-1', documentId: 'content-b'});

    harness.invalidator.releaseConnection('socket-1', 'content-a');
    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-a', harness.now())).toThrow(/expired|closed/i);
    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).not.toThrow();

    harness.invalidator.releaseConnection('socket-1');
    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-b', harness.now())).toThrow(/expired|closed/i);
  });

  it('re-admitting one document refreshes only that document deadline', async () => {
    const harness = makeHarness();
    admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + 10 * SECOND});
    admit(harness, {connectionId: 'socket-1', documentId: 'content-b', expiresAt: harness.now() + 2 * SECOND});
    admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + 20 * SECOND});

    await harness.advance(2 * SECOND);
    expect(harness.closedConnections).toEqual(['socket-1:content-b']);
    expect(() => harness.invalidator.assertUpdateAllowed('socket-1', 'content-a', harness.now())).not.toThrow();
  });

  it('reports an open sibling admission while one document expires', async () => {
    const harness = makeHarness();
    admit(harness, {connectionId: 'socket-1', documentId: 'content-a', expiresAt: harness.now() + SECOND});
    admit(harness, {connectionId: 'socket-1', documentId: 'content-b', expiresAt: harness.now() + 2 * SECOND});

    expect(harness.invalidator.hasOpenAdmission('socket-1')).toBe(true);
    await harness.advance(SECOND);
    expect(harness.closedConnections).toEqual(['socket-1:content-a']);
    expect(harness.invalidator.hasOpenAdmission('socket-1')).toBe(true);

    await harness.advance(SECOND);
    expect(harness.closedConnections).toEqual(['socket-1:content-a', 'socket-1:content-b']);
    expect(harness.invalidator.hasOpenAdmission('socket-1')).toBe(false);
  });
});

function harnessesClose(harness: Harness, connectionIds: string[]): void {
  expect(harness.closedConnections).toEqual(connectionIds.map((id) => `${id}:${id}`));
  expect(harness.closedDocuments).toEqual([]);
}
