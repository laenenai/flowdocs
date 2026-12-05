import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  acquireFlowdocLease,
  releaseFlowdocLease,
} from './concurrency.js';

const mocks = vi.hoisted(() => ({
  connect: vi.fn(),
  query: vi.fn(),
}));

vi.mock('../db-pool.js', () => ({
  pool: {connect: mocks.connect, query: mocks.query},
}));

type StoredLease = {
  direction: 'import' | 'export';
  expiresAt: number;
  leaseId: string;
};

const NOW = new Date('2026-12-05T12:00:00.000Z').getTime();

/** The small Postgres surface used by the lease module, with transactional state. */
class FakeLeaseDatabase {
  readonly leases: StoredLease[] = [];
  readonly advisoryKeys: string[] = [];
  readonly client = {
    query: vi.fn(),
    release: vi.fn(),
  };
  failNextInsert = false;

  constructor() {
    this.client.query.mockImplementation(
      async (sql: string, parameters: unknown[] = []) => {
        if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          return {rowCount: 0, rows: []};
        }
        if (sql.includes('pg_advisory_xact_lock')) {
          this.advisoryKeys.push(parameters[0] as string);
          return {rowCount: 1, rows: [{locked: true}]};
        }
        if (/^DELETE FROM flowdoc_concurrency_leases\s+WHERE expires_at/.test(sql)) {
          for (let index = this.leases.length - 1; index >= 0; index -= 1) {
            if (this.leases[index]!.expiresAt <= NOW) {
              this.leases.splice(index, 1);
            }
          }
          return {rowCount: 0, rows: []};
        }
        if (/^INSERT INTO flowdoc_concurrency_leases/.test(sql)) {
          if (this.failNextInsert) {
            throw new Error('insert failed');
          }
          const [direction, leaseId, ttlMs, limit] = parameters as [
            'import' | 'export',
            string,
            number,
            number,
          ];
          const count = this.leases.filter(
            (lease) => lease.direction === direction,
          ).length;
          if (count >= limit) {
            return {rowCount: 0, rows: []};
          }
          this.leases.push({direction, expiresAt: NOW + ttlMs, leaseId});
          return {rowCount: 1, rows: [{lease_id: leaseId}]};
        }
        throw new Error(`Unexpected transaction SQL: ${sql}`);
      },
    );
  }
}

describe('FlowDoc database concurrency leases', () => {
  let database: FakeLeaseDatabase;

  beforeEach(() => {
    vi.clearAllMocks();
    database = new FakeLeaseDatabase();
    mocks.connect.mockResolvedValue(database.client);
    mocks.query.mockImplementation(
      async (sql: string, parameters: unknown[] = []) => {
        if (!/^DELETE FROM flowdoc_concurrency_leases/.test(sql)) {
          throw new Error(`Unexpected pool SQL: ${sql}`);
        }
        const [direction, leaseId] = parameters as [string, string];
        const index = database.leases.findIndex(
          (lease) => lease.direction === direction && lease.leaseId === leaseId,
        );
        if (index !== -1) {
          database.leases.splice(index, 1);
        }
        return {rowCount: index === -1 ? 0 : 1, rows: []};
      },
    );
  });

  it('acquires a lease under the direction lock and returns its supplied id', async () => {
    const leaseId = await acquireFlowdocLease({
      direction: 'export',
      leaseId: 'export-request-1',
      limit: 2,
      ttlMs: 45_000,
    });

    expect(leaseId).toBe('export-request-1');
    expect(database.advisoryKeys).toEqual(['flowdoc:concurrency:export']);
    expect(database.leases).toEqual([
      {
        direction: 'export',
        expiresAt: NOW + 45_000,
        leaseId: 'export-request-1',
      },
    ]);
    expect(database.client.release).toHaveBeenCalledOnce();
    expect(
      database.client.query.mock.calls.map(([sql]) => sql),
    ).toEqual([
      'BEGIN',
      expect.stringContaining('pg_advisory_xact_lock'),
      expect.stringContaining('WHERE expires_at <= now()'),
      expect.stringContaining('INSERT INTO flowdoc_concurrency_leases'),
      'COMMIT',
    ]);
  });

  it('generates an id when the caller does not supply one', async () => {
    const leaseId = await acquireFlowdocLease({
      direction: 'import',
      limit: 1,
      ttlMs: 30_000,
    });

    expect(leaseId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(database.leases[0]?.leaseId).toBe(leaseId);
  });

  it('deletes expired leases before applying the direction limit', async () => {
    database.leases.push(
      {direction: 'import', expiresAt: NOW - 1, leaseId: 'expired'},
      {direction: 'export', expiresAt: NOW + 60_000, leaseId: 'export-live'},
    );

    const leaseId = await acquireFlowdocLease({
      direction: 'import',
      leaseId: 'import-live',
      limit: 1,
      ttlMs: 30_000,
    });

    expect(leaseId).toBe('import-live');
    expect(database.leases).toEqual([
      {direction: 'export', expiresAt: NOW + 60_000, leaseId: 'export-live'},
      {direction: 'import', expiresAt: NOW + 30_000, leaseId: 'import-live'},
    ]);
  });

  it('returns null without inserting when the direction limit is full', async () => {
    database.leases.push({
      direction: 'export',
      expiresAt: NOW + 60_000,
      leaseId: 'already-live',
    });

    const leaseId = await acquireFlowdocLease({
      direction: 'export',
      leaseId: 'over-limit',
      limit: 1,
      ttlMs: 30_000,
    });

    expect(leaseId).toBeNull();
    expect(database.leases).toEqual([
      {
        direction: 'export',
        expiresAt: NOW + 60_000,
        leaseId: 'already-live',
      },
    ]);
    expect(database.client.release).toHaveBeenCalledOnce();
  });

  it('rolls back and releases the client when acquisition fails', async () => {
    database.failNextInsert = true;

    await expect(
      acquireFlowdocLease({direction: 'import', limit: 1, ttlMs: 30_000}),
    ).rejects.toThrow('insert failed');
    expect(database.client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(database.client.release).toHaveBeenCalledOnce();
  });

  it('releases only the matching direction and lease id', async () => {
    database.leases.push(
      {direction: 'export', expiresAt: NOW + 60_000, leaseId: 'lease-1'},
      {direction: 'import', expiresAt: NOW + 60_000, leaseId: 'lease-2'},
    );

    await releaseFlowdocLease('export', 'lease-1');

    expect(database.leases).toEqual([
      {direction: 'import', expiresAt: NOW + 60_000, leaseId: 'lease-2'},
    ]);
    expect(mocks.query).toHaveBeenCalledWith(expect.any(String), [
      'export',
      'lease-1',
    ]);
  });
});
