import type {PoolClient} from 'pg';

import type {Actor} from './auth-types.js';
import {ENCRYPTION_SCHEME, encryptWithKey, encryptionContext} from './crypto.js';
import {documentLocks, type DocumentLocks} from './document-locks.js';
import {compareStates, hashState, mergeStates} from './document-state.js';
import {
  readStoredState,
  resolveDocumentKey,
  writeStoredState,
} from './document-store.js';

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
  now?: () => Date;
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
      return deps.locks.withTransaction(documentId, async (client) => {
        const stored = await deps.readState({documentId, client});
        if (stored === null) {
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

        const relation = compareStates(stored, state);
        if (relation === 'stored-dominates') {
          // Stale debounced store: the row already contains every struct
          // the incoming state has. Skip it entirely — no rewrite, and no
          // history row for content the document already had.
          return {
            state: stored,
            stateSha256: hashState(stored),
            changed: false,
            historyVersionId: null,
          };
        }
        if (relation === 'equal') {
          // Nothing to write, so no revision bump — but a history flush that
          // has not recorded this state yet still appends. A duplicate
          // state hash is the append helper's unique-index dedupe, which
          // returns null instead of a second version row.
          const stateSha256 = hashState(stored);
          const historyVersionId = history
            ? await deps.appendHistory({
                documentId,
                state: stored,
                stateSha256,
                instanceId,
                actor: history.actor,
                actors: history.actors,
                summary: history.summary,
                client,
              })
            : null;
          return {state: stored, stateSha256, changed: false, historyVersionId};
        }
        return writeRevision(deps, {
          documentId,
          instanceId,
          history,
          client,
          // incoming-dominates replaces outright; concurrent merges so
          // neither side's structs are lost.
          state:
            relation === 'concurrent' ? mergeStates(stored, state) : state,
        });
      });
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
 * Plan ruling R2: Task 5 writes this SQL directly behind
 * `PersistenceDeps.appendHistory`; Task 6 moves it behind the shared
 * history API. It deliberately does not live in history-db.ts, whose pool
 * import would re-create the db.ts module cycle this module exists to
 * avoid.
 */
async function appendVersionRow(
  input: {
    documentId: string;
    state: Uint8Array;
    stateSha256: string;
    instanceId: string;
    actor: Actor;
    actors: Actor[];
    summary: string;
    client: PoolClient;
  },
  createdAt: Date,
): Promise<number | null> {
  const {
    documentId,
    state,
    stateSha256,
    instanceId,
    actor,
    actors,
    summary,
    client,
  } = input;

  // One version row per distinct state. Under the document lock this check
  // cannot race another revision store, and the partial unique index on
  // (document_id, state_sha256) backstops it against any writer that does
  // not take the lock.
  const existing = await client.query(
    `SELECT 1 FROM document_versions
      WHERE document_id = $1 AND state_sha256 = $2
      LIMIT 1`,
    [documentId, stateSha256],
  );
  if (existing.rows[0] !== undefined) {
    return null;
  }

  // Claim the next per-document sequence number under the same lock. A
  // missing row means the document is gone and history must not record
  // it; the row lock this UPDATE takes also pins the parent row for the
  // insert below.
  const claimed = await client.query<{history_seq: string}>(
    `UPDATE documents
        SET history_seq = history_seq + 1
      WHERE id = $1
      RETURNING history_seq`,
    [documentId],
  );
  const claim = claimed.rows[0];
  if (claim === undefined) {
    return null;
  }

  const dek = await resolveDocumentKey(documentId, client);
  if (dek === null) {
    return null;
  }
  const blob = encryptWithKey(
    dek,
    Buffer.from(state),
    encryptionContext(documentId, 'history'),
  );

  const inserted = await client.query<{id: string}>(
    `INSERT INTO document_versions
       (document_id, actor_id, actor_name, actor_color, actors, summary,
        state, encryption, state_nonce, state_tag, created_at,
        version_seq, state_sha256, instance_id)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      documentId,
      actor.id,
      actor.name,
      actor.color ?? null,
      JSON.stringify(actors),
      summary,
      blob.ciphertext,
      ENCRYPTION_SCHEME,
      blob.nonce,
      blob.tag,
      createdAt,
      Number(claim.history_seq),
      stateSha256,
      instanceId,
    ],
  );
  const row = inserted.rows[0];
  return row === undefined ? null : Number(row.id);
}

const productionNow = (): Date => new Date();

const productionDeps: PersistenceDeps = {
  locks: documentLocks,
  readState: ({documentId, client}) => readStoredState(documentId, client),
  writeState: (input) => writeStoredState(input),
  appendHistory: (input) => appendVersionRow(input, productionNow()),
  now: productionNow,
};

export const documentPersistence: DocumentPersistence =
  createDocumentPersistence(productionDeps);

export async function storeDocumentRevision(
  input: StoreRevisionInput,
): Promise<StoredRevision> {
  return documentPersistence.storeRevision(input);
}
