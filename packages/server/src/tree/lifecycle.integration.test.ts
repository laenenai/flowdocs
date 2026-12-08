import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll, afterEach, beforeEach, describe, expect, it} from 'vitest';

import {pool,retentionPool} from '../db-pool.js';
import {createLegalHold, releaseLegalHold} from './privacy.js';
import {runTreeRetention} from './lifecycle.js';
import {deleteTreeFixtures} from './test-fixtures.js';

const ids = new Set<string>();
const days = 86_400_000;

async function document(id: string): Promise<void> {
  await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Retention')", [id, `task11/${id}`]);
  ids.add(id);
}

async function waitForDatabaseLock(statement: string): Promise<void> {
  const deadline = Date.now()+5000;
  while (Date.now() < deadline) {
    const waiting = await pool.query(`SELECT 1 FROM pg_stat_activity
      WHERE wait_event_type='Lock' AND query=$1 LIMIT 1`,[statement]);
    if ((waiting.rowCount ?? 0) > 0) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Database lock handshake not observed: ${statement}`);
}

async function detached(contentId: string, detachedAt: Date): Promise<void> {
  const treeId = randomUUID();
  await document(treeId);
  await document(contentId);
  await pool.query('INSERT INTO document_trees(document_id) VALUES($1)', [treeId]);
  await pool.query('INSERT INTO document_tree_content(content_document_id,tree_document_id,detached_at) VALUES($1,$2,$3)', [contentId, treeId, detachedAt]);
}

/** A real version row; its trigger registers the blocking activity artifact. */
async function version(contentId: string, createdAt: Date): Promise<string> {
  const result = await pool.query<{id: string}>(
    `INSERT INTO document_versions(document_id,actor_id,actor_name,summary,state,created_at,version_seq)
     VALUES($1,'author','Author','authored version',decode('00','hex'),$2,1)
     RETURNING id::text`,
    [contentId, createdAt],
  );
  return result.rows[0]!.id;
}

async function attached(contentId: string): Promise<void> {
  const treeId = randomUUID();
  await document(treeId);
  await document(contentId);
  await pool.query('INSERT INTO document_trees(document_id) VALUES($1)', [treeId]);
  await pool.query('INSERT INTO document_tree_content(content_document_id,tree_document_id) VALUES($1,$2)', [contentId, treeId]);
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
  await Promise.all([pool.end(),retentionPool.end()]);
});

describe.skipIf(!TEST_DATABASE_URL)('reference-aware finite retention', () => {
  it('defaults to dry-run receipts only even when the caller asks for purge', async () => {
    const id = randomUUID();
    await detached(id, new Date(Date.now() - 400 * days));
    const result = await runTreeRetention({now: new Date(), dryRun: false, batchSize: 1000});
    expect(result.candidates).toBeGreaterThanOrEqual(1);
    expect(result.batches).toBe(0);
    expect(result.receipts).toHaveLength(6);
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
    const purge = await runTreeRetention({now, dryRun: false});
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE document_id=$1', [id])).rowCount).toBe(1);
    const contentReceipt = await pool.query('SELECT receipt_hash FROM tree_retention_receipts WHERE receipt_hash=ANY($1) AND retention_class=$2',[purge.receipts,'content']);
    const tombstone = await pool.query('SELECT receipt_hash FROM tree_tombstones WHERE document_id=$1',[id]);
    const erasedLedger = await pool.query("SELECT payload->>'receiptHash' AS receipt_hash FROM tree_security_ledger WHERE event_type='retention.erased' AND document_id=$1",[id]);
    expect(contentReceipt.rows[0]?.receipt_hash).toBe(tombstone.rows[0]?.receipt_hash);
    expect(erasedLedger.rows[0]?.receipt_hash).toBe(tombstone.rows[0]?.receipt_hash);
    expect(tombstone.rows[0]?.receipt_hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('destroys a detached authored document with real version history once content retention expires', async () => {
    const id = randomUUID();
    const now = new Date();
    await detached(id, new Date(now.getTime() - 100 * days));
    const versionId = await version(id, new Date(now.getTime() - 100 * days));
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    const purge = await runTreeRetention({now, dryRun: false});

    // The version artifact is younger than activity retention, so activity
    // cannot retire it. It must not block its own content: the content
    // destruction transaction shreds the version history with the document.
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM document_versions WHERE document_id=$1', [id])).rowCount).toBe(0);
    const artifact = await pool.query('SELECT available,removed_at FROM tree_artifact_copies WHERE id=$1', [`version:${versionId}`]);
    expect(artifact.rows[0]?.available).toBe(false);
    expect(artifact.rows[0]?.removed_at).not.toBeNull();

    // Receipt, tombstone, and ledger remain linked to the same hash.
    const contentReceipt = await pool.query(
      'SELECT receipt_hash FROM tree_retention_receipts WHERE receipt_hash=ANY($1) AND retention_class=$2',
      [purge.receipts, 'content'],
    );
    const tombstone = await pool.query('SELECT resource_kind,receipt_hash FROM tree_tombstones WHERE document_id=$1', [id]);
    expect(tombstone.rows[0]?.resource_kind).toBe('tree-content');
    expect(tombstone.rows[0]?.receipt_hash).toBe(contentReceipt.rows[0]?.receipt_hash);
    const erasedLedger = await pool.query(
      "SELECT payload->>'receiptHash' AS receipt_hash FROM tree_security_ledger WHERE event_type='retention.erased' AND document_id=$1",
      [id],
    );
    expect(erasedLedger.rows[0]?.receipt_hash).toBe(tombstone.rows[0]?.receipt_hash);
  });

  it('retires internal version artifacts by age while their content is still attached', async () => {
    const id = randomUUID();
    const now = new Date();
    await attached(id);
    const versionId = await version(id, new Date(now.getTime() - 400 * days));
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    await runTreeRetention({now, dryRun: false});

    // Activity retention may retire the internal version copy independently of
    // the content marker; the live content document itself is untouched.
    expect((await pool.query('SELECT 1 FROM document_versions WHERE id=$1', [versionId])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(1);
    expect((await pool.query('SELECT available FROM tree_artifact_copies WHERE id=$1', [`version:${versionId}`])).rows[0]?.available).toBe(false);
    expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE document_id=$1', [id])).rowCount).toBe(0);
  });

  it.each(['export','support'] as const)('keeps a detached document alive until its external %s copy is retired', async (kind) => {
    const id = randomUUID();
    const now = new Date();
    await detached(id, new Date(now.getTime() - 400 * days));
    const versionId = await version(id, new Date(now.getTime() - 100 * days));
    const copyId = `${kind}:${randomUUID()}`;
    const retentionClass = kind === 'support' ? 'support' : 'backups';
    try {
      await pool.query('SELECT tree_register_artifact($1,$2,$3,$4,$5,$6,$7)',
        [copyId, kind, id, retentionClass, id, true, now]);
      process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
      process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
      await runTreeRetention({now, dryRun: false});

      // A fresh external copy (not yet expired) blocks content destruction.
      expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM document_versions WHERE id=$1', [versionId])).rowCount).toBe(1);
      expect((await pool.query('SELECT available FROM tree_artifact_copies WHERE id=$1', [copyId])).rows[0]?.available).toBe(true);
      expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE document_id=$1', [id])).rowCount).toBe(0);

      // Once the external copy itself expires, the same run retires it and
      // then destroys the content and its internal version history.
      await pool.query('UPDATE tree_artifact_copies SET created_at=$2 WHERE id=$1',
        [copyId, new Date(now.getTime() - 400 * days)]);
      await runTreeRetention({now, dryRun: false});
      expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(0);
      expect((await pool.query('SELECT 1 FROM document_versions WHERE id=$1', [versionId])).rowCount).toBe(0);
      expect((await pool.query('SELECT available FROM tree_artifact_copies WHERE id=$1', [copyId])).rows[0]?.available).toBe(false);
      expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE document_id=$1', [id])).rowCount).toBe(1);
    } finally {
      await pool.query('DELETE FROM tree_artifact_copies WHERE id=$1', [copyId]).catch(() => undefined);
    }
  });

  it('keeps a legal hold blocking content with real versions until it is released', async () => {
    const id = randomUUID();
    const now = new Date();
    await detached(id, new Date(now.getTime() - 100 * days));
    const versionId = await version(id, new Date(now.getTime() - 100 * days));
    const hold = await createLegalHold({
      scopeKind: 'document', scopeId: id, reasonCode: 'litigation', authority: 'privacy-service',
      creator: {id: 'service-account', name: 'Service'}, reviewAfter: new Date(now.getTime() + 10 * days),
    });
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    await runTreeRetention({now, dryRun: false});
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM document_versions WHERE id=$1', [versionId])).rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE document_id=$1', [id])).rowCount).toBe(0);

    await releaseLegalHold({holdId: hold.holdId, administrator: {id: 'service-account', name: 'Service'}});
    await runTreeRetention({now, dryRun: false});
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [id])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM document_versions WHERE id=$1', [versionId])).rowCount).toBe(0);
    expect((await pool.query('SELECT available FROM tree_artifact_copies WHERE id=$1', [`version:${versionId}`])).rows[0]?.available).toBe(false);
  });

  it('serializes a concurrent legal hold and destruction with exactly one safe winner', async () => {
    const id = randomUUID();
    const now = new Date();
    await detached(id,new Date(now.getTime()-100*days));
    const marker = await pool.query('SELECT tree_document_id FROM document_tree_content WHERE content_document_id=$1',[id]);
    const first = await pool.connect();
    let holdPromise: Promise<string> | undefined;
    let holdSettled = false;
    try {
      await first.query('BEGIN');
      await first.query('SELECT id FROM documents WHERE id=ANY($1) ORDER BY id FOR UPDATE',[[id,marker.rows[0]!.tree_document_id]]);
      // Queue the hold first, then retention, behind the same document rows.
      holdPromise = createLegalHold({scopeKind: 'document',scopeId: id,reasonCode: 'litigation',authority: 'privacy-service',
        creator: {id: 'service-account',name: 'Service'},reviewAfter: new Date(now.getTime()+10*days)})
        .then(({holdId}) => { holdSettled = true; return holdId; });
      await waitForDatabaseLock('SELECT id FROM documents WHERE id=$1 FOR SHARE');
      expect(holdSettled,'hold creation must wait for the destructive document lock').toBe(false);
      process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
      process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
      const retentionPromise = runTreeRetention({now,dryRun:false});
      await waitForDatabaseLock('SELECT id FROM documents WHERE id=ANY($1) ORDER BY id FOR UPDATE');
      await first.query('COMMIT');
      const [holdResult] = await Promise.allSettled([holdPromise,retentionPromise]);
      const remaining = await pool.query('SELECT 1 FROM documents WHERE id=$1',[id]);
      if ((remaining.rowCount ?? 0) === 1) {
        expect(holdResult.status).toBe('fulfilled');
        const holdId = holdResult.status === 'fulfilled' ? holdResult.value : '';
        expect((await pool.query('SELECT 1 FROM tree_legal_holds WHERE id=$1',[holdId])).rowCount).toBe(1);
        await pool.query('DELETE FROM tree_legal_holds WHERE id=$1',[holdId]);
      } else {
        expect(holdResult.status).toBe('rejected');
        expect((await pool.query('SELECT 1 FROM tree_legal_holds h JOIN documents d ON d.id=h.scope_id WHERE h.scope_id=$1',[id])).rowCount).toBe(0);
      }
    } finally {
      await holdPromise?.catch(() => undefined);
      await first.query('ROLLBACK').catch(() => undefined);
      first.release();
    }
  });

  it('sets detached_at only when the final live node reference is removed and clears it on reattach', async () => {
    const id = randomUUID();
    const secondTree = randomUUID();
    await detached(id,new Date(Date.now()-100*days));
    await document(secondTree);
    await pool.query('INSERT INTO document_trees(document_id) VALUES($1)',[secondTree]);
    const tree = await pool.query('SELECT tree_document_id FROM document_tree_content WHERE content_document_id=$1',[id]);
    const firstNode = randomUUID();
    const secondNode = randomUUID();
    await pool.query(`INSERT INTO document_nodes(id,document_id,position,label,content_document_id)
      VALUES($1,$2,0,'one',$3),($4,$5,0,'two',$3)`,
      [firstNode,tree.rows[0]!.tree_document_id,id,secondNode,secondTree]);
    await pool.query('DELETE FROM document_nodes WHERE id=$1',[firstNode]);
    expect((await pool.query('SELECT detached_at FROM document_tree_content WHERE content_document_id=$1',[id])).rows[0]?.detached_at).toBeNull();
    await pool.query('DELETE FROM document_nodes WHERE id=$1',[secondNode]);
    expect((await pool.query('SELECT detached_at FROM document_tree_content WHERE content_document_id=$1',[id])).rows[0]?.detached_at).not.toBeNull();
    await pool.query(`INSERT INTO document_nodes(id,document_id,position,label,content_document_id)
      VALUES($1,$2,0,'reattached',$3)`,[randomUUID(),secondTree,id]);
    expect((await pool.query('SELECT detached_at FROM document_tree_content WHERE content_document_id=$1',[id])).rows[0]?.detached_at).toBeNull();
  });

  it('runs every retention class without content candidates and caps the whole destructive run at 100', async () => {
    const prefix = `task11-${randomUUID()}`;
    const classes = ['content','activity','logs','metrics','backups','support'];
    for (const retentionClass of classes) {
      const count = retentionClass === 'logs' ? 105 : 1;
      for (let index = 0; index < count; index += 1) {
        await pool.query(`INSERT INTO tree_artifact_copies(id,copy_kind,target_document_id,retention_class,created_at)
          VALUES($1,$2,NULL,$3,now()-interval '4000 days')`,
          [`${prefix}-${retentionClass}-${index}`,retentionClass === 'metrics' ? 'metric' : retentionClass === 'backups' ? 'backup' : retentionClass === 'support' ? 'support' : retentionClass === 'logs' ? 'log' : retentionClass === 'activity' ? 'comment' : 'descriptor',retentionClass]);
      }
    }
    const existing = await pool.query<{content_document_id: string}>(`SELECT content_document_id FROM document_tree_content
      WHERE detached_at <= now()-interval '90 days' AND content_document_id<>''`);
    const fenceHolds: string[] = [];
    for (const row of existing.rows) {
      const holdId = randomUUID();
      fenceHolds.push(holdId);
      await pool.query(`INSERT INTO tree_legal_holds(id,scope_kind,scope_id,reason_code,authority,creator_id,review_after)
        VALUES($1,'document',$2,'litigation','test','test',now()+interval '1 day')`,[holdId,row.content_document_id]);
    }
    let result: Awaited<ReturnType<typeof runTreeRetention>>;
    try {
      process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
      process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
      result = await runTreeRetention({now:new Date(),dryRun:false});
    } finally {
      await pool.query('DELETE FROM tree_legal_holds WHERE id=ANY($1)',[fenceHolds]);
    }
    expect(result.candidates).toBe(0);
    expect(result.receipts).toHaveLength(6);
    expect((await pool.query('SELECT count(*)::int AS count FROM tree_artifact_copies WHERE id LIKE $1 AND available',[`${prefix}-logs-%`])).rows[0]?.count).toBe(6);
    const expectedAvailable: Record<string,number> = {activity: 0,logs: 6,metrics: 1,backups: 1,support: 1,content: 1};
    for (const retentionClass of classes.filter((name) => name !== 'logs')) {
      expect((await pool.query('SELECT count(*)::int AS count FROM tree_artifact_copies WHERE id LIKE $1 AND available',[`${prefix}-${retentionClass}-%`])).rows[0]?.count).toBe(expectedAvailable[retentionClass]);
    }
    const receipts = await pool.query('SELECT retention_class,candidate_count,batch_count FROM tree_retention_receipts WHERE receipt_hash=ANY($1)',[result.receipts]);
    expect(receipts.rows).toHaveLength(6);
    expect(receipts.rows.every((row) => row.candidate_count <= 100 && row.batch_count <= 1)).toBe(true);
    await pool.query('DELETE FROM tree_artifact_copies WHERE id LIKE $1',[`${prefix}-%`]);
  });

  it('shares a lowered destructive-action cap between content artifacts and detached documents', async () => {
    const prefix = `task11-cap-${randomUUID()}`;
    const contentIds = [randomUUID(),randomUUID(),randomUUID()];
    for (const id of contentIds) await detached(id,new Date(Date.now()-400*days));
    for (let index = 0; index < 3; index += 1) {
      await pool.query(`INSERT INTO tree_artifact_copies(id,copy_kind,retention_class,created_at)
        VALUES($1,'log','content',now()-interval '400 days')`,[`${prefix}-${index}`]);
    }
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    const first = await runTreeRetention({now:new Date(),dryRun:false,batchSize: 3});
    expect(first.receipts).toHaveLength(6);
    expect((await pool.query('SELECT count(*)::int AS count FROM tree_artifact_copies WHERE id LIKE $1 AND available',[`${prefix}-%`])).rows[0]?.count).toBe(0);
    for (const id of contentIds) expect((await pool.query('SELECT 1 FROM documents WHERE id=$1',[id])).rowCount).toBe(1);
    const receipt = await pool.query('SELECT candidate_count,batch_count FROM tree_retention_receipts WHERE receipt_hash=ANY($1) AND retention_class=$2',[first.receipts,'content']);
    expect(receipt.rows[0]).toMatchObject({candidate_count: 3,batch_count: 1});
    await pool.query('DELETE FROM tree_artifact_copies WHERE id LIKE $1',[`${prefix}-%`]);
  });

  it('expires ordinary activity only after its tree is closed', async () => {
    const id = randomUUID();
    await detached(id,new Date(Date.now()-400*days));
    const tree = await pool.query('SELECT tree_document_id FROM document_tree_content WHERE content_document_id=$1',[id]);
    const treeId = tree.rows[0]!.tree_document_id;
    const eventId = randomUUID();
    await pool.query(`INSERT INTO document_tree_events(id,document_id,tree_version,type,payload,created_at)
      VALUES($1,$2,2,'tree.node.deleted','{}',now()-interval '400 days')`,[eventId,treeId]);
    process.env.TREE_RETENTION_PURGE_ENABLED = 'true';
    process.env.TREE_RETENTION_SIGNOFF = 'tree-v1:90:365:30:90:35:7';
    await runTreeRetention({now:new Date(),dryRun:false});
    expect((await pool.query('SELECT 1 FROM document_tree_events WHERE id=$1',[eventId])).rowCount).toBe(1);
    await pool.query("UPDATE document_trees SET closed_at=now()-interval '400 days' WHERE document_id=$1",[treeId]);
    await runTreeRetention({now:new Date(),dryRun:false});
    expect((await pool.query('SELECT 1 FROM document_tree_events WHERE id=$1',[eventId])).rowCount).toBe(0);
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
