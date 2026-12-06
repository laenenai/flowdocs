import type {PoolClient} from 'pg';

import type {Actor} from './auth-types.js';
import {documentLocks, type DocumentLocks} from './document-locks.js';
import {compareStates, hashState, mergeStates} from './document-state.js';
import {insertVersionRow} from './history-db.js';
import {metrics} from './metrics.js';
import {readStoredState, writeStoredState} from './document-store.js';

export type StoreRevisionInput = {
  documentId: string;
  state: Uint8Array;
  instanceId: string;
  history?: {actor: Actor; actors: Actor[]; summary: string};
};

export type StoredRevision = {
  state: Uint8Array;
  stateSha256: string;
  changed: boolean;
  historyVersionId: number | null;
};

export type DocumentPersistence = {
  storeRevision(input: StoreRevisionInput): Promise<StoredRevision>;
};

export type PersistenceDeps = {
  locks: DocumentLocks;
  readState(input: {
    documentId: string;
    client: PoolClient;
  }): Promise<Uint8Array | null>;
  writeState(input: {
    documentId: string;
    state: Uint8Array;
    instanceId: string;
    client: PoolClient;
  }): Promise<void>;
  appendHistory(input: {
    documentId: string;
    state: Uint8Array;
    stateSha256: string;
    instanceId: string;
    actor: Actor;
    actors: Actor[];
    summary: string;
    client: PoolClient;
  }): Promise<number | null>;
};

/**
 * The transactional document revision store: the correctness core for
 * multi-instance persistence.
 *
 * One transaction under the document's Postgres advisory lock reads the
 * stored state, resolves stale, equal, dominating, and concurrent Yjs
 * states, writes the encrypted snapshot plus state vector/revision, and
 * appends at most one deduped history row. Because every writer serializes
 * on the lock, two instances can never interleave a read-modify-write and
 * silently lose an edit: a stale debounced store is skipped, and a
 * concurrent remote edit is merged instead of overwritten.
 */
export function createDocumentPersistence(
  deps: PersistenceDeps,
): DocumentPersistence {
  return {
    async storeRevision(input: StoreRevisionInput): Promise<StoredRevision> {
      const {documentId, state, instanceId, history} = input;
      // Store duration across every caller (the collaboration debounce,
      // history flushes, restores), with a bounded outcome label.
      const observeDone = metrics.storeSeconds.startTimer();
      try {
        const stored = await deps.locks.withTransaction(
          documentId,
          async (client) => {
            const read = await deps.readState({documentId, client});
            if (read === null) {
              // No stored state (fresh or wiped row): the incoming state is the
              // base. The write itself stays an UPDATE, so a deleted document
              // remains a no-op rather than a resurrection.
              return writeRevision(deps, {
                documentId,
                instanceId,
                history,
                client,
                state,
              });
            }

            const relation = compareStates(read, state);
            if (relation === 'stored-dominates') {
              // Stale debounced store: the row already contains every struct
              // the incoming state has. Skip it entirely — no rewrite, and no
              // history row for content the document already had.
              return {
                state: read,
                stateSha256: hashState(read),
                changed: false,
                historyVersionId: null,
              };
            }
            if (relation === 'equal') {
              // Nothing to write, so no revision bump — but a history flush that
              // has not recorded this state yet still appends. A duplicate
              // state hash is the append helper's unique-index dedupe, which
              // returns null instead of a second version row.
              const stateSha256 = hashState(read);
              const historyVersionId = history
                ? await deps.appendHistory({
                    documentId,
                    state: read,
                    stateSha256,
                    instanceId,
                    actor: history.actor,
                    actors: history.actors,
                    summary: history.summary,
                    client,
                  })
                : null;
              return {
                state: read,
                stateSha256,
                changed: false,
                historyVersionId,
              };
            }
            return writeRevision(deps, {
              documentId,
              instanceId,
              history,
              client,
              // incoming-dominates replaces outright; concurrent merges so
              // neither side's structs are lost.
              state:
                relation === 'concurrent' ? mergeStates(read, state) : state,
            });
          },
        );
        observeDone({outcome: stored.changed ? 'written' : 'skipped'});
        return stored;
      } catch (error) {
        observeDone({outcome: 'error'});
        throw error;
      }
    },
  };
}

async function writeRevision(
  deps: PersistenceDeps,
  args: {
    documentId: string;
    instanceId: string;
    history?: StoreRevisionInput['history'];
    client: PoolClient;
    state: Uint8Array;
  },
): Promise<StoredRevision> {
  const {documentId, instanceId, history, client, state} = args;
  const stateSha256 = hashState(state);
  await deps.writeState({documentId, state, instanceId, client});
  const historyVersionId = history
    ? await deps.appendHistory({
        documentId,
        state,
        stateSha256,
        instanceId,
        actor: history.actor,
        actors: history.actors,
        summary: history.summary,
        client,
      })
    : null;
  return {state, stateSha256, changed: true, historyVersionId};
}

/**
 * Appends at most one deduped history row for a stored revision, on the
 * revision store's transaction client.
 *
 * Plan ruling R2: the version-row SQL lives behind the shared history API
 * (`insertVersionRow` in history-db.ts); the revision store injects it as
 * `PersistenceDeps.appendHistory`. history-db.ts keeps its pool import on
 * db-pool.ts (never db.ts), so this import cannot re-create the db.ts
 * module cycle.
 */
const productionDeps: PersistenceDeps = {
  locks: documentLocks,
  readState: ({documentId, client}) => readStoredState(documentId, client),
  writeState: (input) => writeStoredState(input),
  appendHistory: (input) =>
    insertVersionRow({
      documentId: input.documentId,
      actor: input.actor,
      actors: input.actors,
      summary: input.summary,
      state: input.state,
      // The history timestamp is captured when the append runs, inside
      // the store's lock-protected transaction.
      createdAt: new Date(),
      stateSha256: input.stateSha256,
      instanceId: input.instanceId,
      client: input.client,
    }),
};

export const documentPersistence: DocumentPersistence =
  createDocumentPersistence(productionDeps);

export async function storeDocumentRevision(
  input: StoreRevisionInput,
): Promise<StoredRevision> {
  return documentPersistence.storeRevision(input);
}
