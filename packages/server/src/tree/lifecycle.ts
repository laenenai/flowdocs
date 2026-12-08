import {randomUUID} from 'node:crypto';

import {pool,retentionPool} from '../db-pool.js';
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
type ClassName = keyof LifecycleDays;
const CLASS_ORDER: readonly ClassName[] = ['activity','logs','metrics','backups','support','content'];

/**
 * Copy kinds that live outside the content transaction and therefore block
 * content destruction until they are retired. Every other registered copy
 * (versions, snapshots, comments, replies, assets, renditions, translations,
 * descriptors, anchors, staging, search/cache) is internal: it is shredded in
 * the same transaction as the content and must never block its own erasure.
 */
const EXTERNAL_BLOCKING_COPY_KINDS = ['export', 'support', 'backup'] as const;
const EXTERNAL_BLOCKING_COPY_SQL = EXTERNAL_BLOCKING_COPY_KINDS
  .map((kind) => `'${kind}'`)
  .join(',');

export async function runTreeRetention(input: {
  now: Date; dryRun: boolean; batchSize?: number;
}): Promise<{candidates: number; batches: number; receipts: string[]}> {
  if (!Number.isFinite(input.now.getTime())) throw new Error('Invalid retention time');
  const days = readLifecycleDays(process.env);
  const batchSize = Math.min(100,Math.max(1,Math.floor(input.batchSize ?? 100)));
  const purgeSignedOff = retentionPurgeAuthorized(process.env,days);
  const dryRun = input.dryRun || !purgeSignedOff;
  const scheduleId = lifecycleScheduleId(days);
  await pool.query('SELECT tree_retention_set_controls($1,$2,$3)',[purgeSignedOff,purgeSignedOff ? scheduleId : '',input.now]);
  const client = await retentionPool.connect();
  try {
    await client.query('BEGIN');
    await verifiedTombstoneLedgerHead(client);
    let totalCandidates = 0;
    let totalBatches = 0;
    let remainingDestructiveActions = batchSize;
    const receipts: string[] = [];
    const pendingReceipts: Array<{retentionClass: ClassName;receiptHash: string;candidateCount: number;batchCount: number}> = [];
    for (const retentionClass of CLASS_ORDER) {
      const selectionLimit = dryRun ? batchSize : remainingDestructiveActions;
      const artifactCandidates = (await client.query<{id: string}>(
        `SELECT a.id FROM tree_artifact_copies a
          WHERE a.available AND a.retention_class=$1
            AND a.created_at <= $2::timestamptz-($3||' days')::interval
            AND ($1 <> 'activity' OR a.copy_kind='version'
              OR NOT EXISTS(SELECT 1 FROM document_tree_content c
                   WHERE c.content_document_id=a.target_document_id)
              OR EXISTS(SELECT 1 FROM document_tree_content c JOIN document_trees t ON t.document_id=c.tree_document_id
                   WHERE c.content_document_id=a.target_document_id AND t.closed_at IS NOT NULL
                     AND t.closed_at <= $2::timestamptz-($3||' days')::interval))
            AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL
              AND ((h.scope_kind='document' AND h.scope_id=a.target_document_id)
                OR (h.scope_kind='tree' AND h.scope_id=a.tree_document_id)
                OR (h.scope_kind='backup' AND a.retention_class='backups' AND h.scope_id IN (a.id,a.target_document_id,a.tree_document_id))
                OR (h.scope_kind='log' AND a.retention_class='logs' AND h.scope_id IN (a.id,a.target_document_id,a.tree_document_id))))
          ORDER BY a.created_at,a.id LIMIT $4`,
        [retentionClass,input.now,days[retentionClass],selectionLimit],
      )).rows;
      const receiptHash = privacyHmac(`receipt\0${scheduleId}\0${retentionClass}\0${input.now.toISOString()}\0${dryRun}\0${randomUUID()}\0${artifactCandidates.map((row) => row.id).join(';')}`);
      let classCandidates = artifactCandidates.length;
      if (!dryRun) {
        remainingDestructiveActions = Math.max(0,remainingDestructiveActions-artifactCandidates.length);
        if (retentionClass === 'activity') {
          const expired = await client.query<{tree_expire_tree_activity: number}>(
            'SELECT tree_expire_tree_activity($1,$2,$3)',
            [input.now,days.activity,remainingDestructiveActions],
          );
          const expiredCount = expired.rows[0]?.tree_expire_tree_activity ?? 0;
          classCandidates += expiredCount;
          remainingDestructiveActions = Math.max(0,remainingDestructiveActions-expiredCount);
        }
        for (const artifact of artifactCandidates) {
          await client.query('SELECT tree_retire_artifact($1,$2,$3)',[artifact.id,input.now,days[retentionClass]]);
        }
      }

      let contentCandidates: Candidate[] = [];
      if (retentionClass === 'content') {
        contentCandidates = (await client.query<Candidate>(
          `SELECT c.content_document_id,c.tree_document_id
             FROM document_tree_content c JOIN document_trees t ON t.document_id=c.tree_document_id
            WHERE c.detached_at IS NOT NULL AND c.detached_at <= $1::timestamptz-($2||' days')::interval
              AND NOT EXISTS(SELECT 1 FROM document_nodes n WHERE n.content_document_id=c.content_document_id)
              AND NOT EXISTS(SELECT 1 FROM tree_artifact_copies a WHERE a.target_document_id=c.content_document_id
                AND a.available AND a.blocks_content
                AND a.copy_kind IN (${EXTERNAL_BLOCKING_COPY_SQL}))
              AND coalesce(t.migration_state,'complete') NOT IN ('pending','running')
              AND NOT EXISTS(SELECT 1 FROM tree_legal_holds h WHERE h.released_at IS NULL
                AND ((h.scope_kind='document' AND h.scope_id=c.content_document_id)
                  OR (h.scope_kind='tree' AND h.scope_id=c.tree_document_id)
                  OR (h.scope_kind IN ('backup','log') AND h.scope_id=c.tree_document_id)))
            ORDER BY c.detached_at,c.content_document_id LIMIT $3`,
          [input.now,days.content,dryRun ? batchSize : remainingDestructiveActions],
        )).rows;
        classCandidates += contentCandidates.length;
        totalCandidates += contentCandidates.length;
        if (!dryRun) {
          remainingDestructiveActions = Math.max(0,remainingDestructiveActions-contentCandidates.length);
          const lockIds = [...new Set(contentCandidates.flatMap((row) => [row.content_document_id,row.tree_document_id]))].sort();
          if (lockIds.length > 0) await client.query('SELECT id FROM documents WHERE id=ANY($1) ORDER BY id FOR UPDATE',[lockIds]);
          for (const row of contentCandidates) {
            await client.query('SELECT tree_retention_destroy_content($1,$2,$3,$4,$5)',
              [row.content_document_id,input.now,days.content,
                privacyHmac(`locator\0tree-content\0${row.content_document_id}`),receiptHash]);
          }
        }
      }

      const classBatches = !dryRun && classCandidates > 0 ? 1 : 0;
      pendingReceipts.push({retentionClass,receiptHash,candidateCount: classCandidates,batchCount: classBatches});
      totalBatches += classBatches;
    }
    // Holds and destructors lock document rows before the ledger. Do not invert
    // that order by taking an early per-class ledger lock while later document
    // work remains. Receipt/ledger writes are still atomic with all shredding.
    for (const pending of pendingReceipts) {
      const ledger = await appendSecurityLedgerEntry({
        eventType: 'retention.run',treeDocumentId: null,documentId: null,
        actorId: 'retention-service',occurredAt: input.now,
        payload: {receiptHash: pending.receiptHash,scheduleId,candidateCount: pending.candidateCount,batchCount: pending.batchCount,status: dryRun ? 'dry-run' : 'complete'},
      },client);
      await client.query(
        `INSERT INTO tree_retention_receipts(receipt_hash,schedule_id,retention_class,candidate_count,batch_count,dry_run,destructive,ledger_head_hash,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [pending.receiptHash,scheduleId,pending.retentionClass,pending.candidateCount,pending.batchCount,dryRun,!dryRun,ledger.entryHash,input.now],
      );
      receipts.push(pending.receiptHash);
    }
    await client.query('COMMIT');
    return {candidates: totalCandidates,batches: totalBatches,receipts};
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
