// Unit coverage for the history recorder. The recorder owns the coalescing
// window and the origin filter; every database effect is delegated to the
// injected revision store (the Task 5 transactional store) and to
// history-db, both mocked here. Real SQL, locking, and dedupe are covered
// by history-db.test.ts and document-persistence.integration.test.ts
// against a disposable Postgres.

import type {onChangePayload} from '@hocuspocus/server';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import type {Actor} from './auth.js';
import type {StoreRevisionInput, StoredRevision} from './document-persistence.js';

const mocks = vi.hoisted(() => ({
  getLatestVersionState: vi.fn(),
  insertVersion: vi.fn(),
  insertVersionRow: vi.fn(),
}));

vi.mock('./history-db.js', () => ({
  getLatestVersionState: mocks.getLatestVersionState,
  insertVersion: mocks.insertVersion,
  insertVersionRow: mocks.insertVersionRow,
}));

import {HistoryRecorder} from './history.js';
import {metrics} from './metrics.js';

const DOC_NAME = 'doc-1';
const ACTOR: Actor = {id: 'user-1', name: 'Writer'};
const OTHER_ACTOR: Actor = {id: 'user-2', name: 'Editor', color: '#2563eb'};

const localState = (function build(): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, 'local edit');
  return Y.encodeStateAsUpdate(doc);
})();

const mergedState = (function build(): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, 'local edit merged with remote');
  return Y.encodeStateAsUpdate(doc);
})();

function stateWithText(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

/** A prior version whose content differs from every state above. */
function previousVersionState(): Uint8Array {
  return stateWithText('previous version content');
}

/** A Y.Doc dressed up as the hocuspocus document the payload carries. */
function hocuspocusDocument(state: Uint8Array): Y.Doc & {isDestroyed: boolean} {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return Object.assign(doc, {isDestroyed: false});
}

/** Builds an onChangePayload fake; every key can be overridden. */
function payload(overrides: Record<string, unknown> = {}): onChangePayload {
  return {
    clientsCount: 1,
    context: {user: ACTOR},
    document: hocuspocusDocument(stateWithText('hello')),
    documentName: DOC_NAME,
    instance: {} as never,
    requestHeaders: new Headers(),
    requestParameters: new URLSearchParams(),
    update: new Uint8Array(),
    socketId: 'socket-1',
    transactionOrigin: undefined,
    ...overrides,
  } as unknown as onChangePayload;
}

/** A local (non-redis) change carrying the given state. */
function localPayload(state: Uint8Array): onChangePayload {
  return payload({document: hocuspocusDocument(state)});
}

function storedRevision(
  state: Uint8Array,
  historyVersionId: number | null = 7,
): StoredRevision {
  return {
    state,
    stateSha256: 'hash-1',
    changed: true,
    historyVersionId,
  };
}

/** A store mock whose calls expose the typed StoreRevisionInput. */
function storeRevisionReturning(result: StoredRevision) {
  return vi.fn(async (_input: StoreRevisionInput): Promise<StoredRevision> => result);
}

function storeRevisionThrowing(error: Error) {
  return vi.fn(async (_input: StoreRevisionInput): Promise<StoredRevision> => {
    throw error;
  });
}

beforeEach(() => {
  mocks.getLatestVersionState.mockReset();
  mocks.getLatestVersionState.mockResolvedValue(null);
  mocks.insertVersion.mockReset();
  mocks.insertVersion.mockResolvedValue(null);
  vi.useRealTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('HistoryRecorder.record', () => {
  it('ignores redis-origin changes', () => {
    const recorder = new HistoryRecorder({storeRevision: vi.fn()});
    recorder.record(payload({transactionOrigin: {source: 'redis'}}));
    expect(recorder.pendingCountForTests()).toBe(0);
  });

  it('still queues changes with another transaction origin', () => {
    const recorder = new HistoryRecorder({storeRevision: vi.fn()});
    recorder.record(payload({transactionOrigin: {source: 'import'}}));
    expect(recorder.pendingCountForTests()).toBe(1);
  });

  it('queues local changes without touching the store', () => {
    const storeRevision = vi.fn();
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(payload());
    recorder.record(payload({context: {user: OTHER_ACTOR}}));
    expect(recorder.pendingCountForTests()).toBe(1);
    expect(storeRevision).not.toHaveBeenCalled();
  });

  it('skips changes flagged skipHistory', () => {
    const recorder = new HistoryRecorder({storeRevision: vi.fn()});
    recorder.record(payload({context: {skipHistory: true}}));
    expect(recorder.pendingCountForTests()).toBe(0);
  });

  it('skips changes for an already destroyed document', () => {
    const recorder = new HistoryRecorder({storeRevision: vi.fn()});
    const document = hocuspocusDocument(localState);
    document.isDestroyed = true;
    recorder.record(payload({document}));
    expect(recorder.pendingCountForTests()).toBe(0);
  });
});

describe('HistoryRecorder.flush', () => {
  it('records the merged persisted state returned by the store', async () => {
    const storeRevision = vi.fn(async () => ({
      state: mergedState,
      stateSha256: 'hash-1',
      changed: true,
      historyVersionId: 7,
    }));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await recorder.flush('doc-1');
    expect(storeRevision).toHaveBeenCalledWith(expect.objectContaining({
      state: mergedState,
      history: expect.objectContaining({summary: expect.any(String)}),
    }));
  });

  it('records the flush duration as a metric observation', async () => {
    const storeRevision = storeRevisionReturning(storedRevision(mergedState));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await recorder.flush(DOC_NAME);
    const text = await metrics.registry.getSingleMetricAsString(
      'flowdoc_history_flush_seconds',
    );
    expect(text).toMatch(
      /flowdoc_history_flush_seconds_count\{[^}]*\} [1-9]/,
    );
  });

  it('persists the local snapshot before recording the version', async () => {
    const storeRevision = storeRevisionReturning(storedRevision(localState, null));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await recorder.flush(DOC_NAME);
    expect(storeRevision).toHaveBeenCalledTimes(2);
    expect(storeRevision.mock.calls[0]![0]).toMatchObject({
      documentId: DOC_NAME,
      state: localState,
    });
    // The persist call carries no history metadata: the version row is
    // recorded by the second call, against the post-merge state.
    expect(storeRevision.mock.calls[0]![0].history).toBeUndefined();
    expect(storeRevision.mock.calls[1]![0]).toMatchObject({
      documentId: DOC_NAME,
      state: localState,
    });
  });

  it('starts history when no previous version exists', async () => {
    mocks.getLatestVersionState.mockResolvedValue(null);
    const storeRevision = storeRevisionReturning(storedRevision(mergedState));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await recorder.flush(DOC_NAME);
    const history = storeRevision.mock.calls[1]![0].history!;
    expect(history.summary).toBe('History started');
    expect(history.actor).toEqual(ACTOR);
  });

  it('summarizes the merged state against the previous version', async () => {
    mocks.getLatestVersionState.mockResolvedValue(previousVersionState());
    const storeRevision = storeRevisionReturning(storedRevision(mergedState));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await recorder.flush(DOC_NAME);
    const history = storeRevision.mock.calls[1]![0].history!;
    expect(history.summary).not.toBe('History started');
    expect(typeof history.summary).toBe('string');
    expect(mocks.getLatestVersionState).toHaveBeenCalledWith(DOC_NAME);
  });

  it('coalesces a burst of changes into one version', async () => {
    vi.useFakeTimers();
    const storeRevision = storeRevisionReturning(storedRevision(mergedState));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(payload({context: {user: ACTOR}}));
    await vi.advanceTimersByTimeAsync(600);
    recorder.record(payload({context: {user: OTHER_ACTOR}}));
    await vi.advanceTimersByTimeAsync(1500);
    expect(recorder.pendingCountForTests()).toBe(0);
    expect(storeRevision).toHaveBeenCalledTimes(2);
    const history = storeRevision.mock.calls[1]![0].history!;
    expect(history.actor).toEqual(OTHER_ACTOR);
    expect(history.actors).toEqual([ACTOR, OTHER_ACTOR]);
  });

  it('flushes after 1.5s of quiet', async () => {
    vi.useFakeTimers();
    const storeRevision = storeRevisionReturning(storedRevision(localState, null));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    expect(storeRevision).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1499);
    expect(storeRevision).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(recorder.pendingCountForTests()).toBe(0);
    expect(storeRevision).toHaveBeenCalledTimes(2);
  });

  it('forces a flush once the 5s window is exceeded', async () => {
    vi.useFakeTimers();
    const start = Date.parse('2026-12-06T10:00:00.000Z');
    vi.setSystemTime(start);
    const storeRevision = storeRevisionReturning(storedRevision(localState, null));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    // Keep the burst alive: each change resets the 1.5s timer, so only the
    // 5s cap can end the window.
    for (const offset of [1400, 2800, 4200, 5100]) {
      vi.setSystemTime(start + offset);
      recorder.record(localPayload(localState));
    }
    expect(recorder.pendingCountForTests()).toBe(0);
    await recorder.flushAll();
    expect(storeRevision).toHaveBeenCalledTimes(2);
  });

  it('treats a foreign-key failure during a flush as a no-op', async () => {
    const storeRevision = storeRevisionThrowing(
      Object.assign(new Error('document deleted'), {code: '23503'}),
    );
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await expect(recorder.flush(DOC_NAME)).resolves.toBeUndefined();
  });

  it('logs other store failures without throwing', async () => {
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const storeRevision = storeRevisionThrowing(new Error('database unavailable'));
    const recorder = new HistoryRecorder({storeRevision});
    recorder.record(localPayload(localState));
    await expect(recorder.flush(DOC_NAME)).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalledOnce();
  });
});

describe('HistoryRecorder.recordCreated and recordSnapshot', () => {
  it('recordCreated writes a created version', async () => {
    mocks.insertVersion.mockResolvedValueOnce(1);
    const recorder = new HistoryRecorder({storeRevision: vi.fn()});
    await recorder.recordCreated(DOC_NAME, localState, ACTOR);
    expect(mocks.insertVersion).toHaveBeenCalledWith(
      DOC_NAME,
      ACTOR,
      [ACTOR],
      'Document created',
      localState,
    );
  });

  it('recordSnapshot writes the requested summary', async () => {
    mocks.insertVersion.mockResolvedValueOnce(2);
    const recorder = new HistoryRecorder({storeRevision: vi.fn()});
    await recorder.recordSnapshot(DOC_NAME, localState, ACTOR, 'Snapshot');
    expect(mocks.insertVersion).toHaveBeenCalledWith(
      DOC_NAME,
      ACTOR,
      [ACTOR],
      'Snapshot',
      localState,
    );
  });
});
