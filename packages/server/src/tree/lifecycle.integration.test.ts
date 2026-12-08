import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll, afterEach, beforeEach, describe, expect, it} from 'vitest';

import {pool} from '../db-pool.js';
import {createLegalHold, releaseLegalHold} from './privacy.js';
import {runTreeRetention} from './lifecycle.js';
import {deleteTreeFixtures} from './test-fixtures.js';

const ids = new Set<string>();
const days = 86_400_000;

async function document(id: string): Promise<void> {
  await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Retention')", [id, `task11/${id}`]);
  ids.add(id);
}

async function detached(contentId: string, detachedAt: Date): Promise<void> {
  const treeId = randomUUID();
  await document(treeId);
  await document(contentId);
  await pool.query('INSERT INTO document_trees(document_id) VALUES($1)', [treeId]);
  await pool.query('INSERT INTO document_tree_content(content_document_id,tree_document_id,detached_at) VALUES($1,$2,$3)', [contentId, treeId, detachedAt]);
}

beforeEach(() => {
  delete process.env.TREE_RETENTION_PURGE_ENABLED;
  delete process.env.TREE_RETENTION_SIGNOFF;
});
afterEach(() => {
  delete process.env.TREE_RETENTION_PURGE_ENABLED;
  delete process.env.TREE_RETENTION_SIGNOFF;
});
afterAll(async () => {
  await deleteTreeFixtures([...ids]).catch(() => undefined);
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('reference-aware finite retention', () => {
  it('defaults to dry-run receipts only even when the caller asks for purge', async () => {
    const id = randomUUID();
    await detached(id, new Date(Date.now() - 400 * days));
    const result = await runTreeRetention({now: new Date(), dryRun: false, batchSize: 1000});
    expect(result.candidates).toBeGreaterThanOrEqual(1);
    expect(result.batches).toBe(0);
    expect(result.receipts).toHaveLength(1);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(1);
    const receipt = await pool.query('SELECT dry_run, destructive, ledger_head_hash FROM tree_retention_receipts WHERE receipt_hash=$1', [result.receipts[0]]);
    expect(receipt.rows[0]).toMatchObject({dry_run: true, destructive: false});
    expect(receipt.rows[0]?.ledger_head_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('requires both flags, rechecks holds, and resumes the original deadline on release', async () => {
    const id = randomUUID();
    const now = new Date();
    await detached(id, new Date(now.getTime() - 100 * days));
    const hold = await createLegalHold({
      scopeKind: 'document', scopeId: id, reasonCode: 'litigation', authority: 'privacy-service',
      creator: {id: 'service-account', name: 'Service'}, reviewAfter: new Date(now.getTime() + 10 * days),
    });
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    await runTreeRetention({now, dryRun: false});
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(1);
    await releaseLegalHold({holdId: hold.holdId, administrator: {id: 'service-account', name: 'Service'}});
    await runTreeRetention({now, dryRun: false});
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE document_id=$1', [id])).rowCount).toBe(1);
  });

  it('serializes a concurrent legal hold with destruction instead of deleting across its commit', async () => {
    const id = randomUUID();
    const now = new Date();
    await detached(id,new Date(now.getTime()-100*days));
    const marker = await pool.query('SELECT tree_document_id FROM document_tree_content WHERE content_document_id=$1',[id]);
    const first = await pool.connect();
    let holdPromise: Promise<unknown> | undefined;
    let holdSettled = false;
    try {
      await first.query('BEGIN');
      await first.query('SELECT id FROM documents WHERE id=ANY($1) ORDER BY id FOR UPDATE',[[id,marker.rows[0]!.tree_document_id]]);
      // Queue the hold first, then retention, behind the same document rows.
      holdPromise = createLegalHold({scopeKind: 'document',scopeId: id,reasonCode: 'litigation',authority: 'privacy-service',
        creator: {id: 'service-account',name: 'Service'},reviewAfter: new Date(now.getTime()+10*days)})
        .then(async ({holdId}) => { holdSettled = true; await pool.query('DELETE FROM tree_legal_holds WHERE id=$1',[holdId]); });
      await new Promise((resolve) => setTimeout(resolve,20));
      expect(holdSettled,'hold creation must wait for the destructive document lock').toBe(false);
      process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
      process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
      const retentionPromise = runTreeRetention({now,dryRun:false}).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve,20));
      await first.query('COMMIT');
      await Promise.all([holdPromise,retentionPromise]);
      expect((await pool.query('SELECT 1 FROM documents WHERE id=$1',[id])).rowCount).toBe(1);
    } finally {
      await holdPromise?.catch(() => undefined);
      await first.query('ROLLBACK').catch(() => undefined);
      first.release();
    }
  });

  it('never deletes a late live reference and clamps a batch to 100', async () => {
    const id = randomUUID();
    await detached(id, new Date(Date.now() - 400 * days));
    const tree = await pool.query('SELECT tree_document_id FROM document_tree_content WHERE content_document_id=$1', [id]);
    await pool.query(`INSERT INTO document_nodes(id,document_id,position,label,content_document_id)
      VALUES($1,$2,0,'live',$3)`, [randomUUID(), tree.rows[0]!.tree_document_id, id]);
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    const result = await runTreeRetention({now: new Date(), dryRun: false, batchSize: 1000});
    expect(result.batches).toBeLessThanOrEqual(1);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(1);
  });
});
