import {randomUUID} from 'node:crypto';

import {pool} from '../db-pool.js';
import {
  appendSecurityLedgerEntry, isTreeContentErased, privacyHmac, verifiedTombstoneLedgerHead,
} from './activity-store.js';

export type LifecycleDays = {
  content: number; activity: number; logs: number; metrics: number; backups: number; support: number;
};
export const LIFECYCLE_DEFAULTS: Readonly<LifecycleDays> = Object.freeze({
  content: 90,activity: 365,logs: 30,metrics: 90,backups: 35,support: 7,
});
const MAXIMA: Readonly<LifecycleDays> = Object.freeze({
  content: 365,activity: 3650,logs: 90,metrics: 365,backups: 90,support: 30,
});
const NAMES = {
  content: 'TREE_CONTENT_RETENTION_DAYS',activity: 'TREE_ACTIVITY_RETENTION_DAYS',
  logs: 'TREE_LOG_RETENTION_DAYS',metrics: 'TREE_METRICS_RETENTION_DAYS',
  backups: 'TREE_BACKUP_RETENTION_DAYS',support: 'TREE_SUPPORT_RETENTION_DAYS',
} as const;

function readDay(env: NodeJS.ProcessEnv, key: keyof LifecycleDays): number {
  const raw = env[NAMES[key]]?.trim();
  const fallback = LIFECYCLE_DEFAULTS[key];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${NAMES[key]} must be a positive integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${NAMES[key]} must be a positive integer`);
  if (value > MAXIMA[key]) throw new Error(`${NAMES[key]} must not exceed ${MAXIMA[key]}`);
  return value;
}
export function readLifecycleDays(env: NodeJS.ProcessEnv): LifecycleDays {
  return {content: readDay(env,'content'),activity: readDay(env,'activity'),logs: readDay(env,'logs'),
    metrics: readDay(env,'metrics'),backups: readDay(env,'backups'),support: readDay(env,'support')};
}
export function lifecycleScheduleId(days: LifecycleDays): string {
  return `tree-v1:${days.content}:${days.activity}:${days.logs}:${days.metrics}:${days.backups}:${days.support}`;
}
export function retentionPurgeAuthorized(env: NodeJS.ProcessEnv, days: LifecycleDays): boolean {
  return env.TREE_RETENTION_PURGE_ENABLED?.trim().toLowerCase() === 'true' &&
    env.TREE_RETENTION_SIGNOFF?.trim() === lifecycleScheduleId(days);
}

type Candidate = {content_document_id: string;tree_document_id: string};

export async function runTreeRetention(input: {
  now: Date; dryRun: boolean; batchSize?: number;
}): Promise<{candidates: number; batches: number; receipts: string[]}> {
  if (!Number.isFinite(input.now.getTime())) throw new Error('Invalid retention time');
  const days = readLifecycleDays(process.env);
  const batchSize = Math.min(100,Math.max(1,Math.floor(input.batchSize ?? 100)));
  // Both independent deployment decisions are mandatory. Missing/mismatched
  // sign-off degrades to an auditable dry run, never to destructive execution.
  const dryRun = input.dryRun || !retentionPurgeAuthorized(process.env,days);
  const scheduleId = lifecycleScheduleId(days);
  const selected = await pool.query<Candidate>(
    `SELECT c.content_document_id,c.tree_document_id
       FROM document_tree_content c
       JOIN document_trees t ON t.document_id=c.tree_document_id
      WHERE c.detached_at IS NOT NULL AND c.detached_at <= $1::timestamptz-($2||' days')::interval
        AND NOT EXISTS(SELECT 1 FROM document_nodes n WHERE n.content_document_id=c.content_document_id)
        AND coalesce(t.migration_state,'complete') NOT IN ('pending','running')
        AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL AND true
          AND ((h.scope_kind='document' AND h.scope_id=c.content_document_id)
            OR (h.scope_kind='tree' AND h.scope_id=c.tree_document_id)
            OR (h.scope_kind IN ('backup','log') AND h.scope_id=c.tree_document_id)))
      ORDER BY c.detached_at,c.content_document_id LIMIT $3`,
    [input.now,days.content,batchSize],
  );
  const candidates = selected.rows;
  const ids = candidates.map((row) => row.content_document_id);
  const material = ids.map((id) => privacyHmac(`locator\0tree-content\0${id}`)).sort().join(';');
  const receiptHash = privacyHmac(`receipt\0${scheduleId}\0${input.now.toISOString()}\0${dryRun}\0${randomUUID()}\0${material}`);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await verifiedTombstoneLedgerHead(client);
    let batches = 0;
    if (!dryRun && candidates.length > 0) {
      for (const row of candidates) {
        await client.query(
          'SELECT tree_retention_destroy_content($1,$2,$3,$4,$5)',
          [row.content_document_id,input.now,days.content,
            privacyHmac(`locator\0tree-content\0${row.content_document_id}`),receiptHash],
        );
      }
      batches = 1;
      // Ordinary activity has its own finite schedule; bounded and hold-scoped.
      await client.query(
        `DELETE FROM document_tree_events e USING document_trees t
          WHERE t.document_id=e.document_id AND e.created_at < $1::timestamptz-($2||' days')::interval
            AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL AND true
              AND h.scope_kind IN ('tree','log') AND h.scope_id=t.document_id)
            AND e.ctid IN (SELECT e2.ctid FROM document_tree_events e2 WHERE e2.created_at < $1::timestamptz-($2||' days')::interval LIMIT 100)`,
        [input.now,days.activity],
      );
      await client.query(
        `DELETE FROM document_tree_snapshots s USING document_trees t
          WHERE t.document_id=s.document_id AND s.created_at < $1::timestamptz-($2||' days')::interval
            AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL AND true
              AND h.scope_kind IN ('tree','log') AND h.scope_id=t.document_id)
            AND s.ctid IN (SELECT s2.ctid FROM document_tree_snapshots s2 WHERE s2.created_at < $1::timestamptz-($2||' days')::interval LIMIT 100)`,
        [input.now,days.activity],
      );
      await client.query(
        `UPDATE tree_artifact_copies a SET available=false,removed_at=$1
          WHERE available AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL
            AND ((h.scope_kind='document' AND h.scope_id=a.target_document_id)
              OR (h.scope_kind='tree' AND EXISTS(SELECT 1 FROM document_tree_content c
                   WHERE c.content_document_id=a.target_document_id AND c.tree_document_id=h.scope_id))
              OR (h.scope_kind='backup' AND a.retention_class='backups' AND h.scope_id IN (a.target_document_id,a.copy_kind))
              OR (h.scope_kind='log' AND a.retention_class='logs' AND h.scope_id IN (a.target_document_id,a.copy_kind))))
            AND created_at <= CASE retention_class
            WHEN 'content' THEN $1::timestamptz-($2||' days')::interval
            WHEN 'activity' THEN $1::timestamptz-($3||' days')::interval
            WHEN 'logs' THEN $1::timestamptz-($4||' days')::interval
            WHEN 'metrics' THEN $1::timestamptz-($5||' days')::interval
            WHEN 'backups' THEN $1::timestamptz-($6||' days')::interval
            ELSE $1::timestamptz-($7||' days')::interval END`,
        [input.now,days.content,days.activity,days.logs,days.metrics,days.backups,days.support],
      );
    }
    const ledger = await appendSecurityLedgerEntry({
      eventType: 'retention.run',treeDocumentId: null,documentId: null,
      actorId: 'retention-service',occurredAt: input.now,
      payload: {receiptHash,scheduleId,candidateCount: candidates.length,batchCount: batches,status: dryRun ? 'dry-run' : 'complete'},
    },client);
    await client.query(
      `INSERT INTO tree_retention_receipts(receipt_hash,schedule_id,candidate_count,batch_count,dry_run,destructive,ledger_head_hash,created_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [receiptHash,scheduleId,candidates.length,batches,dryRun,!dryRun,ledger.entryHash,input.now],
    );
    await client.query('COMMIT');
    return {candidates: candidates.length,batches,receipts: [receiptHash]};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function assertTreeContentRestorable(contentDocumentId: string): Promise<void> {
  if (await isTreeContentErased(contentDocumentId)) throw new Error('TreeRestoreContentErased');
}
