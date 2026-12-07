import type {Pool, PoolClient} from 'pg';

import {pool} from './db-pool.js';
import {metrics} from './metrics.js';

const AGENT_LOCK_POLL_INTERVAL_MS = 50;
const DEFAULT_AGENT_LOCK_TIMEOUT_MS = 10_000;

/**
 * Raised when another instance holds the agent lock for a document for longer
 * than the caller's timeout. Callers can catch this to surface a retryable
 * busy response instead of blocking an HTTP request indefinitely.
 */
export class DocumentLockTimeoutError extends Error {
  readonly documentId: string;
  readonly timeoutMs: number;

  constructor(documentId: string, timeoutMs: number) {
    super(
      `Timed out after ${timeoutMs}ms waiting for the agent lock on document ${documentId}`,
    );
    this.name = 'DocumentLockTimeoutError';
    this.documentId = documentId;
    this.timeoutMs = timeoutMs;
  }
}

export type DocumentLocks = {
  withTransaction<T>(
    documentId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T>;
  withAgentLock<T>(
    documentId: string,
    fn: (client: PoolClient) => Promise<T>,
    options?: {timeoutMs?: number},
  ): Promise<T>;
};

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * Cross-instance write coordination backed by Postgres advisory locks.
 *
 * `withTransaction` uses a transaction-scoped lock so every writer on the
 * document serializes and the lock is released by COMMIT/ROLLBACK even if the
 * process dies mid-transaction. `withAgentLock` uses a session-scoped
 * try-lock so agent work that spans multiple transactions still excludes
 * other instances, polling instead of parking inside the blocking variant.
 * The agent callback receives the client that holds the lock: agent reads
 * (for example the markdown base check) must not check out a second pooled
 * connection, which would deadlock the instance once enough waiting agents
 * hold every client.
 *
 * Cleanup failures never leak a poisoned client back into the pool: when a
 * ROLLBACK or `pg_advisory_unlock` fails — or the unlock reports the lock
 * was not held — the session's state is uncertain, so the client is released
 * WITH the error, which makes the pool destroy it (and Postgres releases
 * any session advisory lock when the connection closes). The primary
 * callback/commit error always wins over the cleanup failure.
 */
export function createDocumentLocks(
  pool: Pick<Pool, 'connect' | 'query'>,
): DocumentLocks {
  /**
   * Releases the client: normally back to the pool, but destroyed when a
   * cleanup step failed and the session's state is uncertain.
   */
  function releaseClient(client: PoolClient, cleanupFailure: unknown): void {
    if (cleanupFailure === undefined) {
      client.release();
    } else {
      // pg's release(err) convention: an Error (or any truthy value) makes
      // the pool destroy the client instead of returning it.
      client.release(cleanupFailure instanceof Error ? cleanupFailure : true);
    }
  }

  async function withTransaction<T>(
    documentId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    // Set only when ROLLBACK fails: then the session may still be inside a
    // transaction (or on a dead connection) and must not be reused.
    let cleanupFailure: unknown;
    try {
      await client.query('BEGIN');
      // The blocking advisory-lock query is the cross-instance wait:
      // its duration is the lock-wait signal for the revision store.
      const lockAcquired = metrics.storeLockWaitSeconds.startTimer();
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`document:${documentId}`],
      );
      lockAcquired();
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      // The primary error must win. A failed ROLLBACK is recorded and only
      // decides HOW the client is released — including the case where BEGIN
      // itself failed (then the ROLLBACK errors too and the client is
      // discarded, which is the safe direction for an uncertain session).
      try {
        await client.query('ROLLBACK');
      } catch (failure) {
        cleanupFailure = failure;
      }
      throw error;
    } finally {
      releaseClient(client, cleanupFailure);
    }
  }

  async function withAgentLock<T>(
    documentId: string,
    fn: (client: PoolClient) => Promise<T>,
    options: {timeoutMs?: number} = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_AGENT_LOCK_TIMEOUT_MS;
    const client = await pool.connect();
    // Set only when the unlock fails or reports the lock was not held: the
    // session then still holds `agent:<id>` and must be destroyed, or every
    // future agent write on this document would block on a phantom lock.
    let cleanupFailure: unknown;
    try {
      await acquireAgentLock(client, documentId, timeoutMs);
      try {
        return await fn(client);
      } finally {
        try {
          const unlocked = await client.query<{pg_advisory_unlock: boolean}>(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS pg_advisory_unlock',
            [`agent:${documentId}`],
          );
          if (unlocked.rows[0]?.pg_advisory_unlock !== true) {
            throw new Error(
              `pg_advisory_unlock reported the lock agent:${documentId} was not held`,
            );
          }
        } catch (failure) {
          cleanupFailure = failure;
        }
      }
    } finally {
      releaseClient(client, cleanupFailure);
    }
  }

  return {withTransaction, withAgentLock};
}

/**
 * Agent write entry point for the markdown/block paths. A thin named export
 * over the `documentLocks` singleton so every mutating path in markdown.ts
 * shares one cross-instance lock seam (and tests can mock this module
 * without touching the pool). The callback receives the pooled client that
 * holds the lock so lock-time reads reuse it instead of checking out a
 * second connection.
 */
export function withAgentDocumentLock<T>(
  documentId: string,
  fn: (client: PoolClient) => Promise<T>,
  options?: {timeoutMs?: number},
): Promise<T> {
  return documentLocks.withAgentLock(documentId, fn, options);
}

async function acquireAgentLock(
  client: PoolClient,
  documentId: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await client.query<{locked: boolean}>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
      [`agent:${documentId}`],
    );
    if (result.rows[0]?.locked === true) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new DocumentLockTimeoutError(documentId, timeoutMs);
    }
    await delay(AGENT_LOCK_POLL_INTERVAL_MS);
  }
}

export const documentLocks: DocumentLocks = createDocumentLocks(pool);
