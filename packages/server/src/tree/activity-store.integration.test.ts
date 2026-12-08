import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {Client} from 'pg';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {appendSecurityLedgerEntry, assertCurrentTombstoneLedger, verifiedTombstoneLedgerHead} from './activity-store.js';
import {pool} from '../db-pool.js';

const DB_URL = TEST_DATABASE_URL!;
const runtimeName = 'flowdoc_task11_actual_runtime';
let runtime: Client | undefined;

function runtimeUrl(): string {
  const url = new URL(DB_URL);
  url.username = runtimeName;
  url.password = 'task11-runtime-password';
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
    await pool.query(`GRANT flowdoc_tree_runtime TO ${runtimeName}`);
    runtime = new Client({connectionString: runtimeUrl()});
    await runtime.connect();
  });

  afterAll(async () => {
    await runtime?.end().catch(() => undefined);
    await pool.query(`REVOKE flowdoc_tree_runtime FROM ${runtimeName}`).catch(() => undefined);
    await pool.query(`DROP ROLE IF EXISTS ${runtimeName}`).catch(() => undefined);
    await pool.end();
  });

  it('lets the controlled function append IDs/hashes but forbids mutation, DDL, role escalation and forged context', async () => {
    const client = runtime!;
    const appended = await client.query(
      `SELECT * FROM tree_security_ledger_append(
        'privacy.test', NULL, NULL, 'actor-id', now(),
        '{"requestHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'::jsonb)`,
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
      'privacy.test', NULL, NULL, 'actor-id', now(), '{"resourceKind":"secret target label"}'::jsonb)`));
    await assertCurrentTombstoneLedger();
  });

  it('verifies the whole chain, exposes its head, and fails closed on payload tamper and gaps', async () => {
    const admin = await pool.connect();
    try {
      await admin.query('BEGIN');
      await admin.query(`SELECT tree_security_ledger_touch_activity(
        'privacy.test', 'tree-id', 'document-id', 'actor-id',
        '{"requestHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}'::jsonb)`);
      await assertCurrentTombstoneLedger(admin);
      const valid = await verifiedTombstoneLedgerHead(admin);
      expect(valid).toMatch(/^[a-f0-9]{64}$/);
      const touched = await admin.query('SELECT seq FROM tree_security_ledger ORDER BY seq DESC LIMIT 1');
      const seq = touched.rows[0]!.seq;
      // Explicit superuser fixture bypass tests the verifier independently of
      // the trigger/privilege defence; rollback restores the trigger and row.
      await admin.query('ALTER TABLE tree_security_ledger DISABLE TRIGGER tree_security_ledger_insert_only');
      await admin.query('UPDATE tree_security_ledger SET payload = $2 WHERE seq = $1', [seq, '{"requestHash":"cccc"}']);
      await expect(assertCurrentTombstoneLedger(admin)).rejects.toThrow(/chain|hash|ledger/i);
      await admin.query('ROLLBACK');
      const restored = await verifiedTombstoneLedgerHead(admin);

      await admin.query('BEGIN');
      await admin.query('ALTER TABLE tree_security_ledger DISABLE TRIGGER tree_security_ledger_insert_only');
      await admin.query('DELETE FROM tree_security_ledger WHERE seq = (SELECT max(seq) FROM tree_security_ledger)');
      await expect(assertCurrentTombstoneLedger(admin)).rejects.toThrow(/gap|head|ledger/i);
      await admin.query('ROLLBACK');
      expect(await verifiedTombstoneLedgerHead(admin)).toBe(restored);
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
    const originals = await pool.query('SELECT actor_id FROM tree_security_ledger WHERE event_type = $1', ['privacy.test']);
    expect(originals.rows.every((row) => row.actor_id === 'actor-id')).toBe(true);
  });
});
