import {pool} from '../db-pool.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export type PruneFlowdocAuditOptions = {
  olderThanDays?: number;
  batchSize?: number;
  now?: Date;
  dryRun?: boolean;
};

export type PruneFlowdocAuditResult = {
  candidates: number;
  deleted: number;
  batches: number;
};

function positiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

/**
 * Prune only expired FlowDoc transfer-audit rows. Callers own scheduling and
 * should use dryRun first; this function never changes another audit table.
 */
export async function pruneFlowdocAudit({
  olderThanDays = 365,
  batchSize = 1000,
  now = new Date(),
  dryRun = false,
}: PruneFlowdocAuditOptions = {}): Promise<PruneFlowdocAuditResult> {
  positiveInteger(olderThanDays, 'olderThanDays');
  positiveInteger(batchSize, 'batchSize');
  if (Number.isNaN(now.getTime())) {
    throw new Error('now must be a valid Date');
  }
  const cutoff = new Date(now.getTime() - olderThanDays * DAY_MS);

  if (dryRun) {
    const result = await pool.query<{count: string}>(
      `SELECT count(*) FROM flowdoc_transfers WHERE created_at < $1`,
      [cutoff],
    );
    return {
      batches: 0,
      candidates: Number(result.rows[0]?.count ?? 0),
      deleted: 0,
    };
  }

  let deleted = 0;
  let batches = 0;
  while (true) {
    const result = await pool.query(
      `DELETE FROM flowdoc_transfers
       WHERE id IN (
         SELECT id FROM flowdoc_transfers
         WHERE created_at < $1
         ORDER BY created_at, id
         LIMIT $2
       )`,
      [cutoff, batchSize],
    );
    const batchDeleted = result.rowCount ?? 0;
    deleted += batchDeleted;
    if (batchDeleted === 0) {
      break;
    }
    batches += 1;
    if (batchDeleted < batchSize) {
      break;
    }
  }

  return {batches, candidates: deleted, deleted};
}
