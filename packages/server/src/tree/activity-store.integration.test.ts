import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {Client} from 'pg';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {appendSecurityLedgerEntry, assertCurrentTombstoneLedger, verifiedTombstoneLedgerHead} from './activity-store.js';
import {pool} from '../db-pool.js';

const DB_URL = TEST_DATABASE_URL!;
const runtimeName = 'flowdoc_task11_actual_runtime';
const retentionName = 'flowdoc_task11_actual_retention';
let runtime: Client | undefined;
let retention: Client | undefined;
const fixtureIds = new Set<string>();

function roleUrl(role: string, password: string): string {
  const url = new URL(DB_URL);
  url.username = role;
  url.password = password;
  return url.toString();
}

async function denied(work: () => Promise<unknown>): Promise<void> {
  await expect(work()).rejects.toThrow(/permission|denied|read-only|role|owner|invalid/i);
}

describe.skipIf(!TEST_DATABASE_URL)('actual database roles and tamper-evident activity ledger', () => {
  beforeAll(async () => {
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${runtimeName}') THEN
        CREATE ROLE ${runtimeName} LOGIN PASSWORD 'task11-runtime-password';
      END IF;
    END $$`);
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${retentionName}') THEN
        CREATE ROLE ${retentionName} LOGIN PASSWORD 'task11-retention-password';
      END IF;
    END $$`);
    await pool.query(`GRANT flowdoc_tree_runtime TO ${runtimeName}`);
    await pool.query(`GRANT flowdoc_tree_retention TO ${retentionName}`);
    runtime = new Client({connectionString: roleUrl(runtimeName, 'task11-runtime-password')});
    retention = new Client({connectionString: roleUrl(retentionName, 'task11-retention-password')});
    await runtime.connect();
    await retention.connect();
  });

  afterAll(async () => {
    await runtime?.end().catch(() => undefined);
    await retention?.end().catch(() => undefined);
    for (const id of fixtureIds) {
      await pool.query('DELETE FROM document_tree_content WHERE content_document_id=$1 OR tree_document_id=$1',[id]).catch(() => undefined);
      await pool.query('DELETE FROM document_trees WHERE document_id=$1',[id]).catch(() => undefined);
      await pool.query('DELETE FROM documents WHERE id=$1',[id]).catch(() => undefined);
    }
    await pool.query(`REVOKE flowdoc_tree_runtime FROM ${runtimeName}`).catch(() => undefined);
    await pool.query(`REVOKE flowdoc_tree_retention FROM ${retentionName}`).catch(() => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${runtimeName}`).catch(() => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${retentionName}`).catch(() => undefined);
    await pool.end();
  });

  it('lets the controlled function append IDs/hashes but forbids mutation, DDL, role escalation and forged context', async () => {
    const client = runtime!;
    const appended = await client.query(
      `SELECT * FROM tree_security_ledger_append(
        'privacy.hold.created', NULL, NULL, 'actor-id', now(),
        '{"holdId":"11111111-1111-4111-8111-111111111111","status":"active"}'::jsonb)`,
    );
    expect(appended.rows[0]?.entry_hash).toMatch(/^[a-f0-9]{64}$/);
    for (const sql of [
      "UPDATE tree_security_ledger SET actor_id = 'forged'",
      'DELETE FROM tree_security_ledger',
      'TRUNCATE tree_security_ledger',
      'ALTER TABLE tree_security_ledger ADD COLUMN secret text',
      'CREATE TABLE runtime_ddl_forbidden(id int)',
      'SET ROLE flowdoc_tree_retention',
    ]) await denied(() => client.query(sql));
    // RESET ROLE returns to the same low-privilege login; only SET ROLE escalation is denied.
    await client.query("SELECT set_config('flowdoc.trusted_context', 'retention', false)");
    await denied(() => client.query("UPDATE document_tree_snapshots SET snapshot = '{}'::jsonb"));
    await denied(() => client.query("INSERT INTO tree_security_ledger(event_type, actor_id, occurred_at, payload) VALUES ('forged', 'x', now(), '{}')"));
    await denied(() => client.query('SELECT tree_shred_document(NULL)'));
    await denied(() => client.query(`SELECT * FROM tree_security_ledger_append(
      'erasure.requested', NULL, NULL, 'actor-id', now(), '{"resourceKind":"secret target label"}'::jsonb)`));
    await assertCurrentTombstoneLedger();
  });

  it('denies direct destruction without database controls and leaves content intact', async () => {
    const treeId = randomUUID();
    const contentId = randomUUID();
    fixtureIds.add(treeId);
    fixtureIds.add(contentId);
    for (const id of [treeId,contentId]) {
      await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'SQL control')",[id,`task11/${id}`]);
    }
    await pool.query('INSERT INTO document_trees(document_id) VALUES($1)',[treeId]);
    await pool.query("INSERT INTO document_tree_content(content_document_id,tree_document_id,detached_at) VALUES($1,$2,now()-interval '100 days')",[contentId,treeId]);
    await pool.query('DELETE FROM tree_retention_controls').catch(() => undefined);
    await expect(retention!.query(
      'SELECT tree_retention_destroy_content($1,now(),90,$2,$3)',
      [contentId,'a'.repeat(64),'b'.repeat(64)],
    )).rejects.toThrow(/purge|signoff|control|authorization/i);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1',[contentId])).rowCount).toBe(1);
  });

  it('refuses and preserves a fresh artifact under the actual retention role', async () => {
    const artifactId = `log:fresh-${randomUUID()}`;
    try {
      await pool.query(`INSERT INTO tree_artifact_copies(id,copy_kind,retention_class,created_at)
        VALUES($1,'log','logs',now())`,[artifactId]);
      await pool.query('SELECT tree_retention_set_controls(true,$1,now())',['tree-v1:90:365:30:90:35:7']);
      await expect(retention!.query('SELECT tree_retire_artifact($1,now(),30)',[artifactId]))
        .rejects.toThrow(/age|expiry|retention|schedule/i);
      expect((await pool.query('SELECT available FROM tree_artifact_copies WHERE id=$1',[artifactId])).rows[0]?.available).toBe(true);
    } finally {
      await pool.query('DELETE FROM tree_artifact_copies WHERE id=$1',[artifactId]);
    }
  });

  it('rejects forged event types, non-UUID locators, stale time, and event-inconsistent payloads', async () => {
    const validPayload = JSON.stringify({
      erasureId: randomUUID(),requestHash: 'a'.repeat(64),resourceHmac: 'b'.repeat(64),status: 'pending',
    });
    const append = (eventType: string,treeId: string | null,time: string,payload = validPayload) => retention!.query(
      `SELECT * FROM tree_security_ledger_append($1,$2,NULL,'actor-id',${time},$3::jsonb)`,
      [eventType,treeId,payload],
    );
    await expect(append('privacy.forged',null,'now()')).rejects.toThrow(/event|input|payload/i);
    await expect(append('erasure.requested','not-a-uuid','now()')).rejects.toThrow(/uuid|input|locator/i);
    await expect(append('erasure.requested',null,"now()-interval '2 days'")).rejects.toThrow(/time|range|skew|input/i);
    await expect(append('erasure.requested',null,'now()',JSON.stringify({...JSON.parse(validPayload),status:'complete'})))
      .rejects.toThrow(/payload|status|input/i);
  });

  it('verifies the whole chain, exposes its head, and fails closed on payload tamper and gaps', async () => {
    const admin = await pool.connect();
    try {
      const before = await admin.query<{seq: string | number; entry_hash: string}>(
        'SELECT seq, entry_hash FROM tree_security_ledger ORDER BY seq DESC LIMIT 1',
      );
      const beforeSeq = before.rows[0]!.seq;
      const beforeHash = before.rows[0]!.entry_hash;
      await admin.query('BEGIN');
      await admin.query(`SELECT tree_security_ledger_touch_activity(
        'privacy.correction', NULL, NULL, 'actor-id',
        '{"correctionId":"correction-id","previousEntryHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'::jsonb)`);
      await assertCurrentTombstoneLedger(admin);
      const valid = await verifiedTombstoneLedgerHead(admin);
      expect(valid).toMatch(/^[a-f0-9]{64}$/);
      const touched = await admin.query<{seq: string | number}>(
        'SELECT seq FROM tree_security_ledger ORDER BY seq DESC LIMIT 1',
      );
      const seq = touched.rows[0]!.seq;
      // Explicit superuser fixture bypass tests the verifier independently of
      // the trigger/privilege defence; rollback restores the trigger and row.
      await admin.query('ALTER TABLE tree_security_ledger DISABLE TRIGGER tree_security_ledger_insert_only');
      await admin.query('UPDATE tree_security_ledger SET payload = $2 WHERE seq = $1', [seq, '{"requestHash":"cccc"}']);
      await expect(assertCurrentTombstoneLedger(admin)).rejects.toThrow(/chain|hash|ledger/i);
      await admin.query('ROLLBACK');
      const restoredRow = await admin.query<{entry_hash: string}>(
        'SELECT entry_hash FROM tree_security_ledger WHERE seq = $1',
        [beforeSeq],
      );
      expect(restoredRow.rows[0]?.entry_hash).toBe(beforeHash);

      await admin.query('BEGIN');
      await admin.query('ALTER TABLE tree_security_ledger DISABLE TRIGGER tree_security_ledger_insert_only');
      await admin.query('DELETE FROM tree_security_ledger WHERE seq = (SELECT max(seq) FROM tree_security_ledger)');
      await expect(assertCurrentTombstoneLedger(admin)).rejects.toThrow(/gap|head|ledger/i);
      await admin.query('ROLLBACK');
      const restoredGapRow = await admin.query<{entry_hash: string}>(
        'SELECT entry_hash FROM tree_security_ledger WHERE seq = $1',
        [beforeSeq],
      );
      expect(restoredGapRow.rows[0]?.entry_hash).toBe(beforeHash);
      expect(await verifiedTombstoneLedgerHead(admin)).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
      admin.release();
    }
  });

  it('verifies the same UTC microsecond representation under a different session timezone', async () => {
    const admin = await pool.connect();
    try {
      await admin.query('BEGIN');
      await admin.query("SET LOCAL TIME ZONE 'UTC'");
      await admin.query(`SELECT tree_security_ledger_touch_activity(
        'privacy.correction',NULL,NULL,'actor-id',
        '{"correctionId":"utc-correction","previousEntryHash":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"}'::jsonb)`);
      await assertCurrentTombstoneLedger(admin);
      await admin.query("SET LOCAL TIME ZONE 'America/New_York'");
      await assertCurrentTombstoneLedger(admin);
      await admin.query('ROLLBACK');
    } finally {
      await admin.query('ROLLBACK').catch(() => undefined);
      admin.release();
    }
  });

  it('appends semantic corrections without rewriting the original activity row', async () => {
    const result = await appendSecurityLedgerEntry({
      eventType: 'privacy.correction', treeDocumentId: null, documentId: null,
      actorId: 'privacy-admin', payload: {correctionId: 'correction-id', previousEntryHash: 'a'.repeat(64)},
    });
    expect(result.entryHash).toMatch(/^[a-f0-9]{64}$/);
    const originals = await pool.query("SELECT actor_id FROM tree_security_ledger WHERE event_type='privacy.hold.created' AND payload->>'holdId'=$1", ['11111111-1111-4111-8111-111111111111']);
    expect(originals.rows.every((row) => row.actor_id === 'actor-id')).toBe(true);
  });
});
