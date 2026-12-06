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
 */
export function createDocumentLocks(
  pool: Pick<Pool, 'connect' | 'query'>,
): DocumentLocks {
  async function withTransaction<T>(
    documentId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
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
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function withAgentLock<T>(
    documentId: string,
    fn: (client: PoolClient) => Promise<T>,
    options: {timeoutMs?: number} = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_AGENT_LOCK_TIMEOUT_MS;
    const client = await pool.connect();
    try {
      await acquireAgentLock(client, documentId, timeoutMs);
      try {
        return await fn(client);
      } finally {
        await client
          .query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [
            `agent:${documentId}`,
          ])
          .catch(() => undefined);
      }
    } finally {
      client.release();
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
