// deleteDocumentRecord is a multi-instance lifecycle boundary: the delete
// runs in one transaction under the same per-document advisory lock the
// revision store takes, and only after COMMIT does it publish the
// document_lifecycle notification — a subscriber must never be told about a
// delete that rolled back. The pool is mocked; every assertion rides on a
// recording client, mirroring how the production path drives its pooled
// client.

import type {PoolClient, QueryResult} from 'pg';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
}));

vi.mock('./db-pool.js', () => ({
  pool: {connect: mocks.connect},
}));

import * as crypto from './crypto.js';
import {deleteDocumentRecord} from './db.js';
import {metrics} from './metrics.js';

function result(rows: unknown[] = [], rowCount = rows.length): QueryResult {
  return {rows, rowCount} as QueryResult;
}

type FakeClientOptions = {
  calls: string[];
  parameters?: unknown[][];
  releases?: string[];
  /** Row count the DELETE reports; 1 by default (a row was deleted). */
  deleteRowCount?: number;
  /** Fail the first query whose SQL contains this text. */
  failOn?: string;
};

function fakeClient(options: FakeClientOptions): PoolClient {
  const {calls, parameters, deleteRowCount = 1, failOn} = options;
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      calls.push(sql);
      if (values !== undefined && parameters !== undefined) {
        parameters.push(values);
      }
      if (failOn !== undefined && sql.includes(failOn)) {
        throw new Error('boom');
      }
      if (sql.includes('DELETE FROM documents')) {
        return result([], deleteRowCount);
      }
      return result();
    },
    release: () => {
      options.releases?.push('release');
    },
  };
  return client as unknown as PoolClient;
}

beforeEach(() => {
  mocks.connect.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deleteDocumentRecord', () => {
  it('publishes after the delete transaction commits', async () => {
    const calls: string[] = [];
    await deleteDocumentRecord('doc-1', fakeClient({calls}));
    expect(calls.indexOf('COMMIT')).toBeLessThan(
      calls.findIndex((c) => c.includes('pg_notify')),
    );
  });

  it('takes the document lock, deletes, commits, then notifies when it owns the client', async () => {
    const calls: string[] = [];
    const parameters: unknown[][] = [];
    const releases: string[] = [];
    const client = fakeClient({calls, parameters, releases});
    mocks.connect.mockResolvedValue(client);
    const clear = vi.spyOn(crypto, 'clearDocumentKeyCache');

    await expect(deleteDocumentRecord('doc-1')).resolves.toBe(true);

    // One lock-protected transaction, publish after COMMIT.
    expect(calls[0]).toBe('BEGIN');
    expect(calls[1]).toContain('pg_advisory_xact_lock');
    expect(calls[2]).toContain('DELETE FROM documents WHERE id = $1');
    expect(calls[3]).toBe('COMMIT');
    expect(calls[4]).toBe("SELECT pg_notify('document_lifecycle', $1::text)");
    // The same per-document lock key the revision store takes.
    expect(parameters).toContainEqual(['document:doc-1']);
    expect(parameters).toContainEqual([
      '{"documentId":"doc-1","kind":"deleted"}',
    ]);
    // The local DEK goes away with the commit, not before it.
    expect(clear).toHaveBeenCalledWith('doc-1');
    expect(releases).toEqual(['release']);
  });

  it('rolls back and publishes nothing when the document is already gone', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const client = fakeClient({calls, releases, deleteRowCount: 0});
    const clear = vi.spyOn(crypto, 'clearDocumentKeyCache');

    await expect(deleteDocumentRecord('doc-1', client)).resolves.toBe(false);

    expect(calls).toContain('ROLLBACK');
    expect(calls).not.toContain('COMMIT');
    expect(calls.some((c) => c.includes('pg_notify'))).toBe(false);
    expect(clear).not.toHaveBeenCalled();
    // A caller-supplied client is used, never released.
    expect(releases).toEqual([]);
  });

  it('rolls back, releases, and rethrows when the delete fails', async () => {
    const calls: string[] = [];
    const releases: string[] = [];
    const client = fakeClient({
      calls,
      releases,
      failOn: 'DELETE FROM documents',
    });
    mocks.connect.mockResolvedValue(client);

    await expect(deleteDocumentRecord('doc-1')).rejects.toThrow('boom');

    expect(calls).toContain('ROLLBACK');
    expect(calls).not.toContain('COMMIT');
    expect(calls.some((c) => c.includes('pg_notify'))).toBe(false);
    expect(releases).toEqual(['release']);
  });

  it('keeps the committed delete when the notification publish fails, but never silently', async () => {
    const calls: string[] = [];
    const client = fakeClient({calls, failOn: 'pg_notify'});
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const failuresBefore = await readNotifyFailureCount();
    await expect(deleteDocumentRecord('doc-1', client)).resolves.toBe(true);

    expect(calls).toContain('COMMIT');
    // The delete stays committed, but the failure is an alert signal: the
    // error-level log names the reconciliation sweep that will evict the
    // rooms which missed the notification, and the notify-failure metric
    // ticks (bounded-label metric read below rather than a global count).
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining(
        'reconciliation sweep',
      ),
      'boom',
    );
    const failuresAfter = await readNotifyFailureCount();
    expect(failuresAfter).toBe(failuresBefore + 1);
  });
});

/** Reads the notify-failure counter without depending on its internals. */
async function readNotifyFailureCount(): Promise<number> {
  const text = await metrics.registry.getSingleMetricAsString(
    'flowdoc_document_lifecycle_notify_failures_total',
  );
  // The registry-wide `instance` label rides along; match the value line.
  const match = text.match(
    /flowdoc_document_lifecycle_notify_failures_total(?:\{[^}]*\})? (\d+)/,
  );
  expect(match).not.toBeNull();
  return Number(match![1]);
}
