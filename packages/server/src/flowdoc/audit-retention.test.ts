import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({
  pool: {query: mocks.query},
}));

import {pruneFlowdocAudit} from './audit-retention.js';

beforeEach(() => {
  mocks.query.mockReset();
});

describe('pruneFlowdocAudit', () => {
  it('uses the default 365-day cutoff and parameterized batched deletes', async () => {
    mocks.query
      .mockResolvedValueOnce({rowCount: 1000, rows: []})
      .mockResolvedValueOnce({rowCount: 2, rows: []});
    const now = new Date('2026-12-05T12:00:00.000Z');

    await expect(pruneFlowdocAudit({now})).resolves.toEqual({
      batches: 2,
      candidates: 1002,
      deleted: 1002,
    });

    expect(mocks.query).toHaveBeenCalledTimes(2);
    for (const [sql, params] of mocks.query.mock.calls) {
      expect(sql).toContain('DELETE FROM flowdoc_transfers');
      expect(sql).toContain('created_at < $1');
      expect(sql).toContain('LIMIT $2');
      expect(sql).toContain('id IN');
      expect(params).toEqual([new Date('2025-12-05T12:00:00.000Z'), 1000]);
      expect(sql).not.toContain('flowdoc_imports');
    }
  });

  it('honors a custom cutoff and stops after an empty batch', async () => {
    mocks.query.mockResolvedValue({rowCount: 0, rows: []});
    const now = new Date('2026-12-05T12:00:00.000Z');

    await expect(
      pruneFlowdocAudit({olderThanDays: 30, batchSize: 25, now}),
    ).resolves.toEqual({batches: 0, candidates: 0, deleted: 0});

    expect(mocks.query).toHaveBeenCalledOnce();
    expect(mocks.query.mock.calls[0]?.[1]).toEqual([
      new Date('2026-11-05T12:00:00.000Z'),
      25,
    ]);
  });

  it('counts candidates without deleting in dry-run mode', async () => {
    mocks.query.mockResolvedValueOnce({rowCount: 0, rows: [{count: '42'}]});
    const now = new Date('2026-12-05T12:00:00.000Z');

    await expect(
      pruneFlowdocAudit({olderThanDays: 90, now, dryRun: true}),
    ).resolves.toEqual({batches: 0, candidates: 42, deleted: 0});

    expect(mocks.query).toHaveBeenCalledOnce();
    const [sql, params] = mocks.query.mock.calls[0]!;
    expect(sql).toContain('SELECT count(*)');
    expect(sql).toContain('FROM flowdoc_transfers');
    expect(sql).not.toContain('DELETE');
    expect(sql).not.toContain('flowdoc_imports');
    expect(params).toEqual([new Date('2026-09-06T12:00:00.000Z')]);
  });

  it('propagates delete errors without issuing another batch', async () => {
    mocks.query
      .mockResolvedValueOnce({rowCount: 1000, rows: []})
      .mockRejectedValueOnce(new Error('prune failed'));

    await expect(pruneFlowdocAudit({})).rejects.toThrow('prune failed');
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });

  it('propagates dry-run count errors', async () => {
    mocks.query.mockRejectedValueOnce(new Error('count failed'));

    await expect(pruneFlowdocAudit({dryRun: true})).rejects.toThrow(
      'count failed',
    );
  });

  it.each([
    {olderThanDays: 0},
    {olderThanDays: -1},
    {olderThanDays: 1.5},
    {batchSize: 0},
    {batchSize: 1000.5},
  ])('rejects invalid options before querying: %o', async (options) => {
    await expect(pruneFlowdocAudit(options)).rejects.toThrow(
      /positive integer/,
    );
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
