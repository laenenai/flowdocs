import type {Pool, PoolClient, QueryResult} from 'pg';
import {describe, expect, it} from 'vitest';

import {createDocumentLocks, DocumentLockTimeoutError} from './document-locks.js';
import {metrics} from './metrics.js';

type FakePoolOptions = {
  calls?: string[];
  parameters?: unknown[][];
  releases?: string[];
  locked?: (attempt: number) => boolean;
  clients?: PoolClient[];
  /** Makes pg_advisory_unlock fail (throw) — an uncertain session. */
  failUnlock?: () => boolean;
  /** Makes pg_advisory_unlock report the lock was not held. */
  unlockReportsHeld?: () => boolean;
  /** Makes ROLLBACK fail — an uncertain transaction state. */
  failRollback?: () => boolean;
};

function result(rows: unknown[] = []): QueryResult {
  return {rows, rowCount: rows.length} as QueryResult;
}

function fakePool({
  calls = [],
  parameters = [],
  releases = [],
  locked = () => true,
  clients,
  failUnlock = () => false,
  unlockReportsHeld = () => true,
  failRollback = () => false,
}: FakePoolOptions): Pick<Pool, 'connect' | 'query'> {
  let attempts = 0;
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push(sql);
      if (values !== undefined) {
        parameters.push(values);
      }
      if (sql.includes('pg_try_advisory_lock')) {
        attempts += 1;
        return result([{locked: locked(attempts)}]);
      }
      if (sql.includes('pg_advisory_unlock')) {
        if (failUnlock()) {
          throw new Error('unlock connection died');
        }
        return result([{pg_advisory_unlock: unlockReportsHeld()}]);
      }
      if (sql === 'ROLLBACK') {
        if (failRollback()) {
          throw new Error('rollback connection died');
        }
        return result();
      }
      return result();
    },
    release: (error?: unknown) => {
      releases.push(error === undefined ? 'release' : 'release-error');
    },
  };
  return {
    connect: async () => {
      clients?.push(client as unknown as PoolClient);
      return client as unknown as PoolClient;
    },
    query: async () => result(),
  };
}

describe('document locks', () => {
  it('takes a transaction advisory lock before running the callback', async () => {
    const calls: string[] = [];
    const locks = createDocumentLocks(fakePool({calls}));
    await locks.withTransaction('doc-1', async (client) => {
      calls.push('callback');
      await client.query('SELECT 1');
    });
    expect(calls[0]).toBe('BEGIN');
    expect(calls[1]).toMatch(/pg_advisory_xact_lock/);
    expect(calls).toContain('callback');
    expect(calls.at(-1)).toBe('COMMIT');
  });

  it('keys the transaction lock on the document id', async () => {
    const calls: string[] = [];
    const parameters: unknown[][] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, parameters, releases}),
    );
    await locks.withTransaction('doc-1', async () => undefined);
    expect(parameters).toContainEqual(['document:doc-1']);
    expect(calls[0]).toBe('BEGIN');
    expect(calls.at(-1)).toBe('COMMIT');
    expect(releases).toEqual(['release']);
  });

  it('rolls back and releases the client when the transaction callback throws', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(fakePool({calls, releases}));
    await expect(
      locks.withTransaction('doc-1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(calls).toContain('ROLLBACK');
    expect(calls).not.toContain('COMMIT');
    expect(releases).toEqual(['release']);
  });

  it('releases the agent lock in finally when the callback throws', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(fakePool({calls, releases}));
    await expect(
      locks.withAgentLock('doc-1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(calls.some((sql) => /pg_advisory_unlock/.test(sql))).toBe(true);
    expect(releases).toEqual(['release']);
  });

  it('releases the agent lock after the callback resolves', async () => {
    const calls: string[] = [];
    const parameters: unknown[][] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, parameters, releases}),
    );
    const value = await locks.withAgentLock('doc-1', async () => 'done');
    expect(value).toBe('done');
    expect(parameters).toContainEqual(['agent:doc-1']);
    expect(calls.some((sql) => /pg_try_advisory_lock/.test(sql))).toBe(true);
    expect(calls.some((sql) => /pg_advisory_unlock/.test(sql))).toBe(true);
    expect(releases).toEqual(['release']);
  });

  it('passes the client holding the agent lock to the callback', async () => {
    const calls: string[] = [];
    const clients: PoolClient[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, clients, releases}),
    );
    let seen: PoolClient | undefined;
    const value = await locks.withAgentLock('doc-1', async (client) => {
      seen = client;
      await client.query('SELECT 1');
      return 'done';
    });
    expect(value).toBe('done');
    // The callback runs on the same pooled client that holds the lock, so
    // agent reads never need a second checkout from the shared pool.
    expect(seen).toBe(clients[0]);
    expect(calls).toContain('SELECT 1');
    expect(releases).toEqual(['release']);
  });

  it('throws a typed timeout error without running the callback when the agent lock is busy', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, releases, locked: () => false}),
    );
    const callback = async () => {
      calls.push('callback');
    };
    const failure = locks.withAgentLock('doc-1', callback, {timeoutMs: 0});
    await expect(failure).rejects.toBeInstanceOf(DocumentLockTimeoutError);
    await expect(failure).rejects.toMatchObject({
      name: 'DocumentLockTimeoutError',
      documentId: 'doc-1',
      timeoutMs: 0,
    });
    expect(calls).not.toContain('callback');
    expect(calls.some((sql) => /pg_advisory_unlock/.test(sql))).toBe(false);
    expect(releases).toEqual(['release']);
  });

  it('polls until the agent lock becomes available', async () => {
    const calls: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, locked: (attempt) => attempt > 1}),
    );
    await expect(
      locks.withAgentLock('doc-1', async () => 'acquired', {timeoutMs: 500}),
    ).resolves.toBe('acquired');
    expect(calls.filter((sql) => /pg_try_advisory_lock/.test(sql))).toHaveLength(
      2,
    );
    expect(calls.some((sql) => /pg_advisory_unlock/.test(sql))).toBe(true);
  });

  it('records the advisory lock wait as a metric observation', async () => {
    const calls: string[] = [];
    const locks = createDocumentLocks(fakePool({calls}));
    await locks.withTransaction('doc-1', async () => undefined);
    const text = await metrics.registry.getSingleMetricAsString(
      'flowdoc_document_store_lock_wait_seconds',
    );
    expect(text).toMatch(
      /flowdoc_document_store_lock_wait_seconds_count\{[^}]*\} [1-9]/,
    );
  });

  it('destroys the client when the agent unlock fails, keeping the callback value', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, releases, failUnlock: () => true}),
    );
    // The write finished; only the unlock died. The caller still sees the
    // result, and the poisoned session never returns to the pool.
    await expect(
      locks.withAgentLock('doc-1', async () => 'done'),
    ).resolves.toBe('done');
    expect(calls.some((sql) => /pg_advisory_unlock/.test(sql))).toBe(true);
    expect(releases).toEqual(['release-error']);
  });

  it('destroys the client when the unlock reports the lock was not held', async () => {
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({releases, unlockReportsHeld: () => false}),
    );
    await expect(
      locks.withAgentLock('doc-1', async () => 'done'),
    ).resolves.toBe('done');
    expect(releases).toEqual(['release-error']);
  });

  it('preserves the callback error when both the callback and the unlock fail', async () => {
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({releases, failUnlock: () => true}),
    );
    await expect(
      locks.withAgentLock('doc-1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(releases).toEqual(['release-error']);
  });

  it('destroys the client when the transaction rollback fails, preserving the primary error', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(
      fakePool({calls, releases, failRollback: () => true}),
    );
    await expect(
      locks.withTransaction('doc-1', async () => {
        throw new Error('write failed');
      }),
    ).rejects.toThrow('write failed');
    expect(calls).toContain('ROLLBACK');
    expect(calls).not.toContain('COMMIT');
    expect(releases).toEqual(['release-error']);
  });

  it('returns the client normally when the rollback succeeds', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const locks = createDocumentLocks(fakePool({calls, releases}));
    await expect(
      locks.withTransaction('doc-1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(calls).toContain('ROLLBACK');
    expect(releases).toEqual(['release']);
  });
});
