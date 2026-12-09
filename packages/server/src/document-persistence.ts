import type {PoolClient} from 'pg';

import type {Actor} from './auth-types.js';
import {notifyContentChanged} from './content-events.js';
import {documentLocks, type DocumentLocks} from './document-locks.js';
import {compareStates, hashState, mergeStates} from './document-state.js';
import {
  getLatestVersionState,
  insertVersionRow,
} from './history-db.js';
import {metrics} from './metrics.js';
import {operationalError} from './observability.js';
import {readStoredState, writeStoredState} from './document-store.js';
import {assertResultingDocumentWithinLimit} from './tree/collaboration-limits.js';

export type StoreRevisionInput = {
  documentId: string;
  state: Uint8Array;
  instanceId: string;
  /** Re-checks the live token/attachment/tree generation on the store lock. */
  beforeCommit?: () => Promise<void>;
  history?: {
    actor: Actor;
    actors: Actor[];
    /**
     * Static summary (FlowDoc import path). Mutually exclusive with
     * `summarize`; exactly one of the two must be supplied when `history`
     * is present.
     */
    summary?: string;
    /**
     * Computes the summary INSIDE the store transaction, against the
     * latest recorded version read on the same lock-held client. This is
     * the coalesced-flush contract: merge, latest-version comparison,
     * summary, and append are one lock-held operation, so no interleaving
     * store can slip a newer state between the merge and the append and
     * silently drop the requested version.
     */
    summarize?: (
      previous: Uint8Array | null,
      next: Uint8Array,
    ) => string;
  };
};

/** Content stores without history have no actor; the evidence is still durable. */
const CONTENT_INVALIDATION_ACTOR: Actor = {
  id: 'system:content-persistence',
  name: 'Content persistence',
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
  readLatestHistoryState(input: {
    documentId: string;
    client: PoolClient;
  }): Promise<Uint8Array | null>;
  /**
   * Post-commit wake-up for preview readers. Best-effort and never part of the
   * transaction: a missed signal only leaves a preview stale until the next
   * change or activation, never a lost edit.
   */
  publishChange?(documentId: string): void;
};

/**
 * The transactional document revision store: the correctness core for
 * multi-instance persistence.
 *
 * One transaction under the document's Postgres advisory lock reads the
 * stored state, resolves stale, equal, dominating, and concurrent Yjs
 * states, writes the encrypted snapshot plus state vector/revision, and —
 * when history is requested — reads the latest recorded version, computes
 * the summary, and appends at most one deduped row, all before COMMIT.
 * Because every writer serializes on the lock, two instances can never
 * interleave a read-modify-write and silently lose an edit: a stale
 * debounced store is skipped, and a concurrent remote edit is merged
 * instead of overwritten. Because the summary and the append are in the
 * SAME lock hold as the merge, a history flush can never be split from
 * the state it describes by another instance's store committing in
 * between — the old two-call window where a stale final append saw
 * `stored-dominates` and silently discarded the requested version.
 *
 * A history flush that arrives stale (another instance already persisted
 * a dominating state) appends the CURRENT stored state: the design's
 * "the history flush reads the current stored state under the document
 * lock and uses that". The `(document_id, state_sha256)` unique index
 * dedupes it against whoever recorded that state first.
 */
export function createDocumentPersistence(
  deps: PersistenceDeps,
): DocumentPersistence {
  return {
    async storeRevision(input: StoreRevisionInput): Promise<StoredRevision> {
      const {documentId, state, instanceId, history, beforeCommit} = input;
      assertResultingDocumentWithinLimit(state.byteLength);
      if (
        history !== undefined &&
        history.summary === undefined &&
        history.summarize === undefined
      ) {
        throw new Error(
          'storeRevision history requires either summary or summarize',
        );
      }
      // Store duration across every caller (the collaboration debounce,
      // history flushes, restores), with a bounded outcome label.
      const observeDone = metrics.storeSeconds.startTimer();
      try {
        const stored = await deps.locks.withTransaction(
          documentId,
          async (client) => {
            const read = await deps.readState({documentId, client});
            let finalState: Uint8Array;
            let changed = false;
            if (read === null) {
              // No stored state (fresh or wiped row): the incoming state is
              // the base. The write itself stays an UPDATE, so a deleted
              // document remains a no-op rather than a resurrection.
              finalState = state;
              changed = true;
            } else {
              const relation = compareStates(read, state);
              if (relation === 'stored-dominates' || relation === 'equal') {
                // Stale or identical debounced store: the row already
                // contains every struct the incoming state has — no
                // rewrite and no revision bump. A history flush still
                // appends below: for the equal case the state hash has
                // simply not been recorded yet, and for the stale case the
                // CURRENT stored state is what history must reflect (the
                // flush's own snapshot is outdated, dropping it silently
                // would lose the version entirely, and the unique index
                // makes a duplicate append a no-op anyway).
                finalState = read;
              } else {
                // incoming-dominates replaces outright; concurrent merges
                // so neither side's structs are lost.
                finalState =
                  relation === 'concurrent' ? mergeStates(read, state) : state;
                changed = true;
              }
            }

            // Measure the isolated final candidate before its first write or
            // history append. Repeating the generation/authorization check on
            // this same lock fences a store admitted before a tree mutation.
            assertResultingDocumentWithinLimit(finalState.byteLength);
            await beforeCommit?.();
            if (changed) {
              await deps.writeState({
                documentId,
                state: finalState,
                instanceId,
                client,
              });
            }

            let historyVersionId: number | null = null;
            if (history !== undefined) {
              let summary = history.summary;
              if (summary === undefined) {
                const previous = await deps.readLatestHistoryState({
                  documentId,
                  client,
                });
                summary = history.summarize!(previous, finalState);
              }
              historyVersionId = await deps.appendHistory({
                documentId,
                state: finalState,
                stateSha256: hashState(finalState),
                instanceId,
                actor: history.actor,
                actors: history.actors,
                summary,
                client,
              });
            }
            if (changed) {
              const {enqueueContentInvalidation} = await import(
                './tree/review-db.js'
              );
              await enqueueContentInvalidation(client, {
                contentDocumentId: documentId,
                state: finalState,
                actor: history?.actor ?? CONTENT_INVALIDATION_ACTOR,
              });
            }
            return {
              state: finalState,
              stateSha256: hashState(finalState),
              changed,
              historyVersionId,
            };
          },
        );
        // The outbox row is committed with the bytes. Draining it after the
        // document lock is released keeps tree/content lock order safe; if it
        // fails, the durable row remains for the retry sweep and review paths
        // drain it before deriving or accepting.
        if (stored.changed) {
          try {
            deps.publishChange?.(documentId);
          } catch {
            operationalError('ContentPublishFailed', '/api/content-events');
          }
          try {
            const {drainContentInvalidationsForContentDocument} = await import(
              './tree/review-db.js'
            );
            await drainContentInvalidationsForContentDocument(documentId);
          } catch {
            operationalError('TreePublishFailed', '/api/documents/:id/tree');
          }
        }
        observeDone({outcome: stored.changed ? 'written' : 'skipped'});
        return stored;
      } catch (error) {
        observeDone({outcome: 'error'});
        throw error;
      }
    },
  };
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
  // The summary's comparison base: the newest recorded version, read on
  // the same lock-held client so the summary and the append cannot be
  // split by another instance's store.
  readLatestHistoryState: ({documentId, client}) =>
    getLatestVersionState(documentId, client),
  publishChange: (documentId) => {
    void notifyContentChanged(documentId).catch(() => {
      operationalError('ContentPublishFailed', '/api/content-events');
    });
  },
};

export const documentPersistence: DocumentPersistence =
  createDocumentPersistence(productionDeps);

export async function storeDocumentRevision(
  input: StoreRevisionInput,
): Promise<StoredRevision> {
  return documentPersistence.storeRevision(input);
}
