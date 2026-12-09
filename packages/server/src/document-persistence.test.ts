// Unit coverage for the transactional document revision store. The
// persistence layer is a pure coordinator: inside the document's Postgres
// transaction lock it resolves stale, equal, dominating, and concurrent
// Yjs states and delegates every encrypted read/write/history append to
// injected deps, so these tests run entirely against fakes. The real SQL,
// the advisory-lock serialization, and the history dedupe are covered by
// document-persistence.integration.test.ts against a disposable Postgres.

import type {PoolClient} from 'pg';
import {describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import type {DocumentLocks} from './document-locks.js';
import {hashState} from './document-state.js';
import {
  createDocumentPersistence,
  type PersistenceDeps,
} from './document-persistence.js';
import {metrics} from './metrics.js';

function docWith(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** Extends a lineage: same client history, strictly higher clock. */
function nextStateOf(state: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  doc.getText('t').insert(doc.getText('t').length, text);
  return Y.encodeStateAsUpdate(doc);
}

/**
 * Diverges from a shared base on a fresh client id. Two states built this
 * way from the same base are concurrent: each is ahead on its own client.
 */
function divergentFrom(base: Uint8Array, text: string): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, base);
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

const base = docWith('base');
const stateA = divergentFrom(base, 'from-a');
const stateB = divergentFrom(base, 'from-b');

/** A prior version whose content differs from every state above. */
function previousVersionState(): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, 'previous version content');
  return Y.encodeStateAsUpdate(doc);
}

const historyInput = {
  actor: {id: 'actor-1', name: 'Actor One'},
  actors: [{id: 'actor-1', name: 'Actor One'}],
  summary: 'Concurrent edits',
};

type WriteCapture = {
  documentId: string;
  state: Uint8Array;
  instanceId: string;
};

type AppendCapture = {
  documentId: string;
  state: Uint8Array;
  stateSha256: string;
  instanceId: string;
  summary: string;
};

type FakeDeps = PersistenceDeps & {
  /** The client the fake lock hands to every callback. */
  client: PoolClient;
  /** Every writeState call, in order. */
  writes: WriteCapture[];
  /** Every appendHistory call, in order. */
  appends: AppendCapture[];
  /** Every post-commit content change signal, in order. */
  changes: string[];
};

/**
 * The PersistenceDeps shape with in-memory functions and a fake
 * DocumentLocks that runs the callback immediately on a shared fake
 * client.
 */
function fakeDeps(options: {
  storedState?: Uint8Array | null;
  appendHistory?: PersistenceDeps['appendHistory'];
  latestHistoryState?: Uint8Array | null;
} = {}): FakeDeps {
  const client = {
    query: vi.fn(async () => ({rows: [], rowCount: 0})),
  } as unknown as PoolClient;
  const writes: WriteCapture[] = [];
  const appends: AppendCapture[] = [];
  const changes: string[] = [];
  const innerAppend = options.appendHistory ?? vi.fn(async () => null);
  // vi.fn cannot infer a signature assignable to the generic lock methods,
  // so the mocks are cast to the DocumentLocks method types; expect() still
  // sees the runtime mocks for call assertions.
  const withTransaction = vi.fn(
    async <T>(
      _documentId: string,
      fn: (client: PoolClient) => Promise<T>,
    ) => fn(client),
  );
  const withAgentLock = vi.fn(
    async <T>(_documentId: string, fn: () => Promise<T>) => fn(),
  );
  return {
    client,
    writes,
    appends,
    changes,
    locks: {
      withTransaction:
        withTransaction as unknown as DocumentLocks['withTransaction'],
      withAgentLock: withAgentLock as unknown as DocumentLocks['withAgentLock'],
    },
    readState: vi.fn(async () => options.storedState ?? null),
    writeState: vi.fn(
      async (input: {
        documentId: string;
        state: Uint8Array;
        instanceId: string;
        client: PoolClient;
      }) => {
        const {documentId, state, instanceId} = input;
        writes.push({documentId, state, instanceId});
      },
    ),
    appendHistory: vi.fn(
      async (
        input: Parameters<PersistenceDeps['appendHistory']>[0],
      ): Promise<number | null> => {
        appends.push({
          documentId: input.documentId,
          state: input.state,
          stateSha256: input.stateSha256,
          instanceId: input.instanceId,
          summary: input.summary,
        });
        return innerAppend(input);
      },
    ),
    readLatestHistoryState: vi.fn(
      async () => options.latestHistoryState ?? null,
    ),
    publishChange: (documentId: string) => {
      changes.push(documentId);
    },
  };
}

describe('document revision store', () => {
  it('skips a stale incoming state when the stored vector dominates', async () => {
    // Two independent Y.Docs get different client ids, which compareStates
    // correctly reports as concurrent, never dominant (the Task 4 ruling).
    // A stored state dominates only when it shares the incoming state's
    // client lineage, so the stale state below is an ancestor the stored
    // state already contains.
    const incoming = docWith('old');
    const stored = nextStateOf(incoming, 'newer');
    const deps = fakeDeps({storedState: stored});
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: incoming,
      instanceId: 'i-1',
    });
    expect(result.changed).toBe(false);
    expect(result.state).toEqual(stored);
    // A stale store must not rewrite the row or record history.
    expect(deps.writes).toEqual([]);
    expect(deps.appends).toEqual([]);
    expect(deps.changes).toEqual([]);
  });

  it('merges concurrent states and writes one history row', async () => {
    const deps = fakeDeps({
      storedState: stateA,
      appendHistory: vi.fn(async () => 7),
    });
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateB,
      instanceId: 'i-1',
      history: historyInput,
    });
    expect(result.changed).toBe(true);
    expect(result.historyVersionId).toBe(7);
    expect(result.stateSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(deps.changes).toEqual(['doc-1']);
    // The stored result is the merge: neither side's text is lost.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, result.state);
    expect(doc.getText('t').toString()).toContain('from-a');
    expect(doc.getText('t').toString()).toContain('from-b');
  });

  it('stores the incoming state when the document has no stored state', async () => {
    const deps = fakeDeps({storedState: null});
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateA,
      instanceId: 'i-1',
    });
    expect(result.changed).toBe(true);
    expect(result.state).toEqual(stateA);
    expect(deps.writes).toEqual([
      {documentId: 'doc-1', state: stateA, instanceId: 'i-1'},
    ]);
    expect(result.historyVersionId).toBeNull();
  });

  it('writes a dominating incoming state without merging', async () => {
    const stored = docWith('base');
    const incoming = nextStateOf(stored, 'more');
    const deps = fakeDeps({storedState: stored});
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: incoming,
      instanceId: 'i-1',
    });
    expect(result.changed).toBe(true);
    expect(result.state).toEqual(incoming);
    expect(deps.writes).toEqual([
      {documentId: 'doc-1', state: incoming, instanceId: 'i-1'},
    ]);
  });

  it('appends history for a changed revision when it is requested', async () => {
    const deps = fakeDeps({
      storedState: stateA,
      appendHistory: vi.fn(async () => 42),
    });
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateB,
      instanceId: 'i-9',
      history: historyInput,
    });
    expect(result.historyVersionId).toBe(42);
    expect(deps.appends).toHaveLength(1);
    expect(deps.appends[0]).toMatchObject({
      documentId: 'doc-1',
      stateSha256: result.stateSha256,
      instanceId: 'i-9',
      summary: historyInput.summary,
    });
  });

  it('skips the history append when no history is requested', async () => {
    const deps = fakeDeps({storedState: stateA});
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateB,
      instanceId: 'i-1',
    });
    expect(result.changed).toBe(true);
    expect(result.historyVersionId).toBeNull();
    expect(deps.appends).toEqual([]);
  });

  it('appends the current stored state when a history flush arrives stale', async () => {
    // Review I2 regression: another instance persisted a dominating state
    // after this flush captured its snapshot. The stale snapshot must not
    // rewrite the row, but the requested version must not be silently
    // dropped either — history records the CURRENT stored state (the
    // design's "the history flush reads the current stored state under
    // the document lock and uses that"), deduped by the unique index
    // against whoever recorded that state first.
    const incoming = docWith('old');
    const stored = nextStateOf(incoming, 'newer');
    const deps = fakeDeps({
      storedState: stored,
      appendHistory: vi.fn(async () => 7),
    });
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: incoming,
      instanceId: 'i-1',
      history: historyInput,
    });
    expect(result.changed).toBe(false);
    expect(result.state).toEqual(stored);
    expect(result.historyVersionId).toBe(7);
    // No row rewrite — but exactly one append, carrying the stored state.
    expect(deps.writes).toEqual([]);
    expect(deps.appends).toHaveLength(1);
    expect(deps.appends[0]?.state).toEqual(stored);
    expect(deps.appends[0]?.stateSha256).toBe(hashState(stored));
  });

  it('records nothing at all for a skipped stale store without a history request', async () => {
    const incoming = docWith('old');
    const stored = nextStateOf(incoming, 'newer');
    const deps = fakeDeps({
      storedState: stored,
      appendHistory: vi.fn(async () => 7),
    });
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: incoming,
      instanceId: 'i-1',
    });
    expect(result.changed).toBe(false);
    expect(result.historyVersionId).toBeNull();
    expect(deps.writes).toEqual([]);
    expect(deps.appends).toEqual([]);
  });

  it('computes the summary inside the lock against the latest recorded version', async () => {
    // Built once: two Y.Docs get different (random) client ids, so the
    // assertion below must compare against the exact instance the fake
    // returned, not a freshly encoded equivalent.
    const previousVersion = previousVersionState();
    const deps = fakeDeps({
      storedState: stateA,
      latestHistoryState: previousVersion,
      appendHistory: vi.fn(async () => 11),
    });
    const persistence = createDocumentPersistence(deps);
    const summarize = vi.fn(() => 'edited the document');
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateB,
      instanceId: 'i-1',
      history: {...historyInput, summary: undefined, summarize},
    });
    expect(result.historyVersionId).toBe(11);
    // The comparison base is read on the SAME lock-held client as the
    // append — no second checkout, no window between the two.
    expect(deps.readLatestHistoryState).toHaveBeenCalledWith({
      documentId: 'doc-1',
      client: deps.client,
    });
    expect(summarize).toHaveBeenCalledWith(previousVersion, result.state);
    expect(deps.appends[0]?.summary).toBe('edited the document');
    // The append runs on the same lock-held client as the state write.
    expect(deps.appendHistory).toHaveBeenCalledWith(
      expect.objectContaining({documentId: 'doc-1', client: deps.client}),
    );
  });

  it('refuses a history request carrying neither summary nor summarize', async () => {
    const persistence = createDocumentPersistence(fakeDeps({storedState: stateA}));
    await expect(
      persistence.storeRevision({
        documentId: 'doc-1',
        state: stateB,
        instanceId: 'i-1',
        history: {actor: historyInput.actor, actors: historyInput.actors},
      }),
    ).rejects.toThrow(/summary or summarize/);
  });

  it('does not rewrite an equal state but still appends its history', async () => {
    const deps = fakeDeps({
      storedState: stateA,
      appendHistory: vi.fn(async () => 3),
    });
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateA,
      instanceId: 'i-1',
      history: historyInput,
    });
    expect(result.changed).toBe(false);
    expect(result.state).toEqual(stateA);
    // Equal: no new revision and no rewrite...
    expect(deps.writes).toEqual([]);
    // ...but a state hash that has no version row yet still records
    // history; a duplicate hash is the append helper's unique-index
    // dedupe, which returns null.
    expect(result.historyVersionId).toBe(3);
    expect(deps.appends).toHaveLength(1);
    expect(deps.appends[0]?.stateSha256).toBe(result.stateSha256);
  });

  it('leaves an equal revision untouched when no history is requested', async () => {
    const deps = fakeDeps({storedState: stateA});
    const persistence = createDocumentPersistence(deps);
    const result = await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateA,
      instanceId: 'i-1',
    });
    expect(result.changed).toBe(false);
    expect(result.state).toEqual(stateA);
    expect(result.historyVersionId).toBeNull();
    expect(deps.writes).toEqual([]);
    expect(deps.appends).toEqual([]);
  });

  it('runs the whole store inside the document transaction lock', async () => {
    const deps = fakeDeps({
      storedState: stateA,
      appendHistory: vi.fn(async () => 7),
    });
    const persistence = createDocumentPersistence(deps);
    await persistence.storeRevision({
      documentId: 'doc-1',
      state: stateB,
      instanceId: 'i-1',
      history: historyInput,
    });
    expect(deps.locks.withTransaction).toHaveBeenCalledTimes(1);
    expect(deps.locks.withTransaction).toHaveBeenCalledWith(
      'doc-1',
      expect.any(Function),
    );
    // Every dep runs on the client the lock handed out: one transaction.
    expect(deps.readState).toHaveBeenCalledWith({
      documentId: 'doc-1',
      client: deps.client,
    });
    expect(deps.writeState).toHaveBeenCalledWith(
      expect.objectContaining({documentId: 'doc-1', client: deps.client}),
    );
    expect(deps.appendHistory).toHaveBeenCalledWith(
      expect.objectContaining({documentId: 'doc-1', client: deps.client}),
    );
  });

  it('records the store duration under the outcome label', async () => {
    const written = createDocumentPersistence(fakeDeps({storedState: null}));
    await written.storeRevision({
      documentId: 'doc-1',
      state: stateA,
      instanceId: 'i-1',
    });
    const skipped = createDocumentPersistence(
      fakeDeps({storedState: nextStateOf(stateA, 'newer')}),
    );
    await skipped.storeRevision({
      documentId: 'doc-2',
      state: stateA,
      instanceId: 'i-1',
    });
    let threw: unknown;
    try {
      await createDocumentPersistence({
        ...fakeDeps({storedState: null}),
        writeState: vi.fn(async () => {
          throw new Error('flush failed');
        }),
      }).storeRevision({documentId: 'doc-3', state: stateA, instanceId: 'i-1'});
    } catch (error) {
      threw = error;
    }
    expect(threw).toBeDefined();

    const text = await metrics.registry.getSingleMetricAsString(
      'flowdoc_document_store_seconds',
    );
    // Bounded outcomes: written, skipped (stale or equal), and error.
    expect(text).toMatch(
      /flowdoc_document_store_seconds_count\{[^}]*outcome="written"\} [1-9]/,
    );
    expect(text).toMatch(
      /flowdoc_document_store_seconds_count\{[^}]*outcome="skipped"\} [1-9]/,
    );
    expect(text).toMatch(
      /flowdoc_document_store_seconds_count\{[^}]*outcome="error"\} [1-9]/,
    );
  });
});
