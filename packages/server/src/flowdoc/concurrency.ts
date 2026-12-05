import {randomUUID} from 'node:crypto';

import {pool} from '../db-pool.js';
import type {FlowdocTransferDirection} from './audit-db.js';

export async function acquireFlowdocLease(input: {
  direction: FlowdocTransferDirection;
  limit: number;
  ttlMs: number;
  leaseId?: string;
}): Promise<string | null> {
  const leaseId = input.leaseId ?? randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      [`flowdoc:concurrency:${input.direction}`],
    );
    await client.query(
      `DELETE FROM flowdoc_concurrency_leases
        WHERE expires_at <= now()`,
    );
    const acquired = await client.query<{lease_id: string}>(
      `INSERT INTO flowdoc_concurrency_leases
         (direction, lease_id, expires_at)
       SELECT $1, $2, now() + ($3::bigint * interval '1 millisecond')
        WHERE (SELECT COUNT(*)
                 FROM flowdoc_concurrency_leases
                WHERE direction = $1) < $4
       RETURNING lease_id`,
      [input.direction, leaseId, input.ttlMs, input.limit],
    );
    await client.query('COMMIT');
    return acquired.rows[0]?.lease_id ?? null;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function releaseFlowdocLease(
  direction: FlowdocTransferDirection,
  leaseId: string,
): Promise<void> {
  await pool.query(
    `DELETE FROM flowdoc_concurrency_leases
      WHERE direction = $1 AND lease_id = $2`,
    [direction, leaseId],
  );
}
