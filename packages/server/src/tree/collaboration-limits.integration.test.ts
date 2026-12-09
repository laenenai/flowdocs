import type {PoolClient} from 'pg';
import {describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import type {DocumentLocks} from '../document-locks.js';
import {createDocumentPersistence, type PersistenceDeps} from '../document-persistence.js';
import {
  COLLABORATION_LIMITS,
  stageAndMeasureIsolatedUpdate,
} from './collaboration-limits.js';

function textStateOfEncodedSize(targetBytes: number, text = 'x'): Uint8Array {
  let length = Math.max(1, targetBytes - 64);
  let encoded: Uint8Array = new Uint8Array();
  for (let iterations = 0; iterations < 8; iterations += 1) {
    const doc = new Y.Doc();
    doc.getText('body').insert(0, text.repeat(length));
    encoded = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    if (encoded.byteLength === targetBytes) return encoded;
    length += targetBytes - encoded.byteLength;
    if (length < 1) throw new Error('Could not construct the requested state size');
  }
  throw new Error(`State size did not converge: wanted ${targetBytes}, got ${encoded.byteLength}`);
}

function updateFrom(base: Uint8Array, append: string): Uint8Array {
  const original = new Y.Doc();
  Y.applyUpdate(original, base);
  const before = Y.encodeStateVector(original);
  original.getText('body').insert(original.getText('body').length, append);
  const update = Y.encodeStateAsUpdate(original, before);
  original.destroy();
  return update;
}

function persistenceWith(storedState: Uint8Array | null) {
  const writes: Uint8Array[] = [];
  // This harness stores non-tree content documents; the invalidation lookup
  // must simply find no owning tree node and skip the outbox write.
  const client = {
    query: vi.fn(async () => ({rows: [], rowCount: 0})),
  } as unknown as PoolClient;
  const locks = {
    withTransaction: async <T>(_id: string, work: (client: PoolClient) => Promise<T>) => work(client),
    withAgentLock: async <T>(_id: string, work: () => Promise<T>) => work(),
  } as DocumentLocks;
  const deps: PersistenceDeps = {
    locks,
    readState: async () => storedState,
    writeState: async ({state}) => { writes.push(state); },
    appendHistory: async () => null,
    readLatestHistoryState: async () => null,
  };
  return {persistence: createDocumentPersistence(deps), writes};
}

describe('isolated post-merge resulting document limits', () => {
  it('accepts exact and under 16 MiB candidates and rejects 16 MiB + 1 without touching committed bytes', async () => {
    const exact = textStateOfEncodedSize(COLLABORATION_LIMITS.resultingDocumentBytes);
    const exactBefore = new Uint8Array(exact);
    const emptyUpdate = Y.encodeStateAsUpdate(new Y.Doc());
    const committed = await stageAndMeasureIsolatedUpdate({committedState: exact, update: emptyUpdate});
    expect(committed.candidateState.byteLength).toBe(16_777_216);
    expect(Buffer.compare(exact, exactBefore)).toBe(0);

    await expect(stageAndMeasureIsolatedUpdate({committedState: exact, update: updateFrom(exact, 'x')}))
      .rejects.toMatchObject({status: 409, code: 'DocumentSizeLimitExceeded'});
    expect(Buffer.compare(exact, exactBefore)).toBe(0);

    const under = textStateOfEncodedSize(COLLABORATION_LIMITS.resultingDocumentBytes - 1);
    await expect(stageAndMeasureIsolatedUpdate({committedState: under, update: emptyUpdate}))
      .resolves.toMatchObject({candidateState: expect.any(Uint8Array)});
  }, 60_000);

  it('rejects concurrent debounced stores whose isolated merge exceeds 16 MiB before state/history writes', async () => {
    const half = Math.floor(COLLABORATION_LIMITS.resultingDocumentBytes / 2) + 100;
    const stored = textStateOfEncodedSize(half, 'a');
    const incoming = textStateOfEncodedSize(half, 'b');
    const {persistence, writes} = persistenceWith(stored);

    let rejection: unknown;
    try {
      await persistence.storeRevision({documentId: 'large', state: incoming, instanceId: 'instance-a'});
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toMatchObject({status: 409, code: 'DocumentSizeLimitExceeded'});
    expect(writes).toEqual([]);

    // A later ordinary valid store still executes normally; rejection did not
    // poison the persistence coordinator or leave a partial merged revision.
    const small = new Y.Doc();
    small.getText('body').insert(0, 'small');
    const smallState = Y.encodeStateAsUpdate(small);
    const next = persistenceWith(null);
    await next.persistence.storeRevision({documentId: 'small', state: smallState, instanceId: 'instance-a'});
    expect(next.writes).toEqual([smallState]);
  }, 60_000);

  it('commits an exact 16 MiB store once and returns a readable revision', async () => {
    const exact = textStateOfEncodedSize(COLLABORATION_LIMITS.resultingDocumentBytes);
    const {persistence, writes} = persistenceWith(null);
    const result = await persistence.storeRevision({documentId: 'exact', state: exact, instanceId: 'instance-a'});
    expect(result.changed).toBe(true);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toBe(exact);
    const readable = new Y.Doc();
    Y.applyUpdate(readable, result.state);
    expect(readable.getText('body').length).toBeGreaterThan(16_000_000);
    readable.destroy();
  }, 60_000);
});
