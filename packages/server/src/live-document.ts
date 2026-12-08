import type {Hocuspocus} from '@hocuspocus/server';
import type {PoolClient} from 'pg';
import * as Y from 'yjs';

import {getDevUser, type Actor} from './auth.js';
import {internalOperationContext} from './auth-request.js';
import {
  DocumentLockTimeoutError,
  withAgentDocumentLock,
} from './document-locks.js';
import {stateVectorOf} from './document-state.js';
import {readStoredState} from './document-store.js';
import {bindHeadlessDocument, createHeadlessEditor} from './editor.js';
import {HttpError} from './types.js';

export type LiveContext = {
  editor: ReturnType<typeof createHeadlessEditor>;
  document: Y.Doc;
  transact: (fn: () => void) => Promise<void>;
  /** The pooled client held by the document agent lock. */
  client: PoolClient;
};

/**
 * Guards a destructive edit against a live room that is still catching up.
 *
 * `openDirectConnection` resolves once the room is loaded, but on a
 * multi-instance deployment the latest persisted state may still be in
 * flight (peer initial sync, or a snapshot another instance stored after
 * this room loaded). The live room's state vector must therefore cover
 * every client clock in the latest stored state; a write against a room
 * that is missing persisted content would silently drop it. When the room
 * cannot confirm a current base the caller disconnects it and the client
 * retries.
 *
 * The stored state is read on the caller's client — the one held by the
 * agent lock — so the check never needs a second checkout from the shared
 * pool (with waiting agents holding every client, a second checkout would
 * deadlock the instance).
 */
export async function assertDocumentBaseCurrent(input: {
  documentId: string;
  document: Y.Doc;
  client: Pick<PoolClient, 'query'>;
}): Promise<void> {
  const stored = await readStoredState(input.documentId, input.client);
  if (stored === null) {
    // Nothing persisted yet: any live room is a current base.
    return;
  }
  const live = Y.decodeStateVector(Y.encodeStateVector(input.document));
  const persisted = Y.decodeStateVector(stateVectorOf(stored));
  for (const [client, clock] of persisted) {
    if ((live.get(client) ?? 0) < clock) {
      throw new HttpError(
        503,
        'Document is syncing; retry',
        'DocumentSyncPending',
      );
    }
  }
}

/**
 * Open a headless editor bound to a live Hocuspocus document, run `fn` under
 * the Postgres document agent lock, and release the binding and direct
 * connection afterwards.
 *
 * The Postgres agent lock serializes this path against agent writes on every
 * other instance; the in-process chain in `locks.ts` could only serialize
 * calls within one process. A lock timeout is busy, not failed: surface it as
 * a retryable 503 so the API never reports an internal error for plain
 * contention.
 *
 * ORDERING (pool-deadlock fix): the room is opened — and, for a non-resident
 * document, LOADED — before the lock checks out its pool client. The
 * Hocuspocus database fetch performs its own pool checkout; with the load
 * inside the lock, DB_POOL_MAX cold agent sessions wedge the whole pool
 * permanently: every lock holder waits for a second checkout that only
 * another lock holder's release can satisfy.
 *
 * Loading before the lock does not weaken the serialization guarantee. The
 * lock exists to protect the read-check-write window, and that window is
 * unchanged: the base check reads the stored state on the lock-held client
 * and the mutation runs inside the same lock hold, so no second agent write
 * can interleave between them (a peer that opens its connection while we wait
 * still cannot transact until it holds the lock itself). A room can only gain
 * content while it is open — concurrent room updates are CRDT merges — so a
 * room loaded before the lock is at least as current as one loaded under it,
 * and a room that cannot cover the lock-time stored state is still rejected
 * by the base check with the same retryable 503.
 */
export async function withLiveDocument<T>(
  hocuspocus: Hocuspocus,
  documentId: string,
  fn: (ctx: LiveContext) => T | Promise<T>,
  actor: Actor = getDevUser(),
  skipHistory = false,
): Promise<T> {
  const connection = await hocuspocus.openDirectConnection(
    documentId,
    // Server-owned direct work is the only claim-free operation context. Brand
    // it explicitly: an unbranded `{skipHistory, user}` context is a normal
    // client-looking context and is denied by the live hooks on its first
    // mutation.
    internalOperationContext(actor, {skipHistory}),
  );
  const document = connection.document;
  if (!document) {
    // A failed load must not leak the direct connection.
    await connection.disconnect({unloadImmediately: false});
    throw new Error(`Document not loaded: ${documentId}`);
  }

  const editor = createHeadlessEditor();
  const bound = bindHeadlessDocument(editor, document, documentId);

  try {
    try {
      return await withAgentDocumentLock(documentId, async (client) => {
        await assertDocumentBaseCurrent({documentId, document, client});
        return await fn({
          document,
          editor,
          transact: (write) =>
            connection.transact(() => {
              write();
            }),
          client,
        });
      });
    } catch (error) {
      if (error instanceof DocumentLockTimeoutError) {
        throw new HttpError(
          503,
          'Document is busy; retry',
          'DocumentLockTimeout',
        );
      }
      throw error;
    }
  } finally {
    bound.dispose();
    await connection.disconnect({unloadImmediately: false});
  }
}
