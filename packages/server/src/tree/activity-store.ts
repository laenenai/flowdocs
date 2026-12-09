import {createHmac} from 'node:crypto';

import type {PoolClient} from 'pg';

import {pool} from '../db-pool.js';

export type Queryable = Pick<PoolClient, 'query'>;
export type LedgerPayloadValue = string | number | boolean | null;
export type SecurityLedgerInput = {
  eventType: string;
  treeDocumentId: string | null;
  documentId: string | null;
  actorId: string;
  occurredAt?: Date;
  payload: Record<string, LedgerPayloadValue>;
};
export type LedgerRow = {
  seq: string | number;
  prev_hash: string;
  entry_hash: string;
  payload_hash: string;
  expected_payload_hash: string;
  event_type: string;
  tree_document_id: string | null;
  document_id: string | null;
  actor_id: string;
  occurred_at: Date | string;
  expected_entry_hash: string;
};

export async function appendSecurityLedgerEntry(
  input: SecurityLedgerInput,
  db: Queryable = pool,
): Promise<{seq: number; entryHash: string; payloadHash: string}> {
  const result = await db.query<{
    seq: string | number; entry_hash: string;
    payload_hash: string;
  }>(
    `SELECT seq,entry_hash,payload_hash
       FROM tree_security_ledger_append($1,$2,$3,$4,$5,$6::jsonb)`,
    [input.eventType,input.treeDocumentId,input.documentId,input.actorId,
      input.occurredAt ?? new Date(),JSON.stringify(input.payload)],
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error('Security ledger append returned no receipt');
  return {seq: Number(row.seq),entryHash: row.entry_hash,payloadHash: row.payload_hash};
}

type VerifiedLedgerRow = LedgerRow & {state_seq: string | number; state_head: string};

/** One snapshot verifies every link plus controlled height/head and returns that exact head. */
async function verifyLedger(db: Queryable): Promise<string> {
  const rows = await db.query<VerifiedLedgerRow>(
    `SELECT s.seq AS state_seq,s.head_hash AS state_head,l.*
       FROM tree_security_ledger_state s
       LEFT JOIN LATERAL (
         SELECT seq,prev_hash,entry_hash,payload_hash,event_type,tree_document_id,document_id,actor_id,occurred_at,
           encode(sha256(convert_to(payload::text,'UTF8')),'hex') AS expected_payload_hash,
           encode(sha256(convert_to(concat_ws(E'\\x1f',seq::text,prev_hash,payload_hash,event_type,
             coalesce(tree_document_id,''),coalesce(document_id,''),actor_id,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),'UTF8')),'hex') AS expected_entry_hash
           FROM tree_security_ledger ORDER BY seq ASC
       ) l ON true
      WHERE s.singleton=1`,
  );
  const state = rows.rows[0];
  if (state === undefined) throw new Error('Tombstone ledger state is unavailable');
  let previous = '0'.repeat(64);
  let expectedSeq = 1;
  for (const row of rows.rows) {
    if (row.seq === null) continue;
    if (Number(row.seq) !== expectedSeq) throw new Error('Tombstone ledger gap detected');
    if (row.prev_hash !== previous || row.payload_hash !== row.expected_payload_hash ||
      row.entry_hash !== row.expected_entry_hash) throw new Error('Tombstone ledger hash chain mismatch');
    previous = row.entry_hash;
    expectedSeq += 1;
  }
  if (Number(state.state_seq) !== expectedSeq - 1 || state.state_head !== previous) {
    throw new Error('Tombstone ledger head/gap mismatch');
  }
  return state.state_head;
}

export async function assertCurrentTombstoneLedger(db: Queryable = pool): Promise<void> {
  await verifyLedger(db);
}

export async function verifiedTombstoneLedgerHead(db: Queryable = pool): Promise<string> {
  return verifyLedger(db);
}

export function privacyHmac(value: string): string {
  const configured = process.env.TREE_PRIVACY_HMAC_KEY?.trim();
  let key: Buffer | undefined;
  if (configured !== undefined && configured !== '') {
    key = Buffer.from(configured, 'base64url');
    if (key.length !== 32 || key.toString('base64url') !== configured) {
      throw new Error('TREE_PRIVACY_HMAC_KEY must be a canonical base64url 32-byte key');
    }
  } else {
    const dev = process.env.ENCRYPTION_DEV_KEY?.trim();
    if (dev !== undefined && dev !== '') {
      key = Buffer.from(dev, 'base64');
      if (key.length !== 32) throw new Error('ENCRYPTION_DEV_KEY must decode to exactly 32 bytes');
    }
  }
  if (key === undefined) {
    if (process.env.NODE_ENV === 'production') throw new Error('TREE_PRIVACY_HMAC_KEY is required in production');
    key = Buffer.from('Zmxvd2RvYy10cmVlLXByaXZhY3ktZGV2LWtleS0zMiE', 'base64url');
  }
  return createHmac('sha256',key).update(value).digest('hex');
}

export type ArtifactCopyKind = 'snapshot' | 'version' | 'comment' | 'reply' | 'asset' | 'rendition' | 'translation' | 'descriptor' | 'anchor' | 'search' | 'cache' | 'export' | 'staging' | 'support' | 'backup' | 'log' | 'metric' | 'signoff' | 'review-event' | 'block-lock';

/** Register only bounded identifiers; artifact bytes remain in their owning store. */
export async function registerTreeArtifactCopy(input: {
  id: string;
  copyKind: ArtifactCopyKind;
  targetDocumentId: string | null;
  retentionClass: 'content' | 'activity' | 'logs' | 'metrics' | 'backups' | 'support';
  ownerArtifactId?: string | null;
  blocksContent?: boolean;
  createdAt?: Date;
}, db: Queryable = pool): Promise<void> {
  await db.query('SELECT tree_register_artifact($1,$2,$3,$4,$5,$6,$7)',[
    input.id,input.copyKind,input.targetDocumentId,input.retentionClass,
    input.ownerArtifactId ?? null,input.blocksContent ?? true,input.createdAt ?? new Date(),
  ]);
}

export async function isTreeContentErased(
  contentDocumentId: string,
  db: Queryable = pool,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM tree_tombstones WHERE resource_kind='tree-content' AND document_id=$1
       UNION ALL SELECT 1 FROM tree_tombstones WHERE resource_kind='tree-content'
         AND locator_hash=$2 LIMIT 1`,
    [contentDocumentId,privacyHmac(`locator\0tree-content\0${contentDocumentId}`)],
  );
  return (result.rowCount ?? 0) > 0;
}

export type BackupReturnResource = {
  resourceKind: 'tree-content' | 'comment' | 'asset' | 'export' | 'support-bundle';
  resourceLocator: string;
};

/**
 * Admit every resource a backup would make live again. The ledger is verified
 * once, then all exact (kind, locator) pairs are checked in one indexed
 * lookup, so a valid archive with thousands of comment threads cannot turn
 * admission into thousands of full-ledger scans.
 */
export async function assertBackupReturnAllowedBatch(inputs: readonly BackupReturnResource[], db: Queryable = pool): Promise<void> {
  await assertCurrentTombstoneLedger(db);
  if (inputs.length === 0) return;
  const kinds = inputs.map((input) => input.resourceKind);
  const hashes = inputs.map((input) => privacyHmac(`locator\0${input.resourceKind}\0${input.resourceLocator}`));
  const result = await db.query(
    `SELECT 1 FROM tree_tombstones t
       JOIN unnest($1::text[],$2::text[]) AS candidate(resource_kind,locator_hash)
         ON candidate.resource_kind=t.resource_kind AND candidate.locator_hash=t.locator_hash
      LIMIT 1`,
    [kinds,hashes],
  );
  if ((result.rowCount ?? 0) > 0) throw new Error('BackupReturnTombstonedResource');
}

/** The current verified chain must be admitted before any backup key/media is considered. */
export async function assertBackupReturnAllowed(input: BackupReturnResource, db: Queryable = pool): Promise<void> {
  await assertBackupReturnAllowedBatch([input], db);
}
