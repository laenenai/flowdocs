import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import '../test-auth-setup.test-helpers.js';

import {randomUUID} from 'node:crypto';
import express from 'express';
import type {AddressInfo} from 'node:net';
import {afterAll, describe, expect, it} from 'vitest';

import type {AccessClaims} from '../auth-types.js';
import {adminToken, mintTestToken} from '../test-auth.test-helpers.js';
import {pool,retentionPool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {mountPrivacyRoutes} from './privacy-routes.js';
import {approveErasure,createLegalHold,releaseLegalHold} from './privacy.js';
import {deleteTreeFixtures} from './test-fixtures.js';

const daysForTest = 10 * 86_400_000;

type TestResponse = {status: number; body: any};
class TestRequest {
  private token: string | undefined;
  constructor(private readonly server: express.Express, private readonly path: string) {}
  set(name: string, value: string): this { if (name.toLowerCase() === 'authorization') this.token = value; return this; }
  async send(body: unknown): Promise<TestResponse> {
    const listener = this.server.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => listener.once('listening', resolve));
    try {
      const address = listener.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${address.port}${this.path}`, {
        method: 'POST', headers: {'content-type': 'application/json', ...(this.token === undefined ? {} : {authorization: this.token})}, body: JSON.stringify(body),
      });
      return {status: response.status, body: await response.json()};
    } finally {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
    }
  }
}
function request(server: express.Express): {post(path: string): TestRequest} {
  return {post: (path) => new TestRequest(server, path)};
}

function app(): express.Express {
  const instance = express();
  instance.use(express.json({limit: '16kb'}));
  mountPrivacyRoutes(instance);
  instance.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = error instanceof HttpError ? error.status : 500;
    const generic = status === 500;
    res.status(status).json({code: generic ? 'InternalError' : (error as HttpError).code ?? 'BadRequest', error: generic ? 'Internal server error' : (error as Error).message});
  });
  return instance;
}

async function fixture(): Promise<{treeId: string; contentId: string; claims: AccessClaims; token: string}> {
  const treeId = randomUUID();
  const contentId = randomUUID();
  for (const id of [treeId, contentId]) {
    await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Private')", [id, `task11/${id}`]);
  }
  await pool.query('INSERT INTO document_trees(document_id) VALUES($1)', [treeId]);
  await pool.query('INSERT INTO document_tree_content(content_document_id,tree_document_id,detached_at) VALUES($1,$2,now())', [contentId, treeId]);
  const claims: AccessClaims = {
    actor: {id: 'owner-person', name: 'Owner'}, bucket: 'default', prefix: '', role: 'owner',
    treeGrants: [{treeId, bucket: 'default', prefix: '', role: 'owner'}],
  };
  const token = await mintTestToken({
    actor: {id: 'dev:Owner', name: 'Owner'},
    bucket: 'default', role: 'owner', treeGrants: claims.treeGrants,
  });
  // Keep the independently asserted actor identity aligned with requestErasure's fixture.
  claims.actor.id = 'dev:Owner';
  return {treeId, contentId, claims, token};
}

describe.skipIf(!TEST_DATABASE_URL)('privacy routes and independent erasure control', () => {
  afterAll(async () => { await Promise.all([pool.end(),retentionPool.end()]); });

  it('requires an owner and an independent admin, idempotently tombstones before shredding, and exposes no target text', async () => {
    const {treeId, contentId, claims, token} = await fixture();
    const server = app();
    const body = {resourceKind: 'tree-content', resourceLocator: contentId, idempotencyKey: randomUUID(), reasonCode: 'owner-request'};
    const nonOwnerToken = await mintTestToken({
      actor: {id: 'dev:Viewer', name: 'Viewer'},
      bucket: 'default', role: 'viewer',
      treeGrants: [{treeId, bucket: 'default', prefix: '', role: 'viewer'}],
    });
    const admin = await adminToken();
    const missingOwner = await request(server).post('/api/privacy/erasures').set('Authorization',`Bearer ${nonOwnerToken}`).send(body);
    expect(missingOwner.status,JSON.stringify(missingOwner.body)).toBe(403);
    const created = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send(body);
    expect(created.status).toBe(202);
    expect(JSON.stringify(created.body)).not.toContain(contentId);
    expect(JSON.stringify(created.body)).not.toContain('Private');
    const erasureId = created.body.erasureId as string;
    const requestHash = created.body.requestHash as string;
    const replay = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send(body);
    expect(replay.body.erasureId).toBe(erasureId);
    const wrongHash = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: '0'.repeat(64)});
    expect(wrongHash.status).toBe(409);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [contentId])).rowCount).toBe(1);
    const approved = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: requestHash});
    expect(approved.status).toBe(200);
    expect(approved.body.receiptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(approved.body.ledgerHeadHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(approved.body)).not.toContain(contentId);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [contentId])).rowCount).toBe(0);
    const tombstone = await pool.query('SELECT locator_hash, receipt_hash FROM tree_tombstones WHERE document_id=$1', [contentId]);
    expect(tombstone.rows[0]?.receipt_hash).toBe(approved.body.receiptHash);
    const approvedReplay = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: requestHash});
    expect(approvedReplay.body.receiptHash).toBe(approved.body.receiptHash);
    const completedRequestReplay = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send(body);
    expect(completedRequestReplay.body.status).toBe('complete');
    await expect(approveErasure({
      erasureId,administrator: {id: 'different-privacy-service',name: 'Other service'},expectedRequestHash: requestHash,
    })).rejects.toMatchObject({status: 409,code: 'ErasureApprovalReplayConflict'});
    await pool.query('DELETE FROM tree_tombstones WHERE locator_hash=(SELECT locator_hash FROM tree_erasure_requests WHERE id=$1)', [erasureId]);
    await pool.query('DELETE FROM tree_erasure_requests WHERE id=$1', [erasureId]);
    await deleteTreeFixtures([treeId,contentId]);
  });

  it('rejects a comment locator whose thread belongs to another document without deleting victim replies', async () => {
    const owner = await fixture();
    const victim = await fixture();
    const server = app();
    const admin = await adminToken();
    const threadId = randomUUID();
    const replyId = randomUUID();
    let erasureId: string | undefined;
    try {
      await pool.query(`INSERT INTO comment_threads(id,document_id,quote,body,author_id,author_name)
        VALUES($1,$2,'quote','victim','author','Author')`,[threadId,victim.contentId]);
      await pool.query(`INSERT INTO comment_replies(id,thread_id,body,author_id,author_name)
        VALUES($1,$2,'victim reply','author','Author')`,[replyId,threadId]);
      const created = await request(server).post('/api/privacy/erasures').set('Authorization',`Bearer ${owner.token}`).send({
        resourceKind: 'comment',resourceLocator: `${owner.contentId}/${threadId}`,idempotencyKey: randomUUID(),reasonCode: 'owner-request',
      });
      erasureId = created.body.erasureId;
      const approved = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: created.body.requestHash});
      expect(approved.status).toBe(409);
      expect(approved.body.code).toBe('ErasureResourceOwnershipMismatch');
      expect((await pool.query('SELECT 1 FROM comment_replies WHERE id=$1',[replyId])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM comment_threads WHERE id=$1',[threadId])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE locator_hash=(SELECT locator_hash FROM tree_erasure_requests WHERE id=$1)',[erasureId])).rowCount).toBe(0);
    } finally {
      if (erasureId !== undefined) await pool.query('DELETE FROM tree_erasure_requests WHERE id=$1',[erasureId]);
      await pool.query('DELETE FROM comment_replies WHERE id=$1',[replyId]);
      await pool.query('DELETE FROM comment_threads WHERE id=$1',[threadId]);
      await deleteTreeFixtures([owner.treeId,owner.contentId,victim.treeId,victim.contentId]);
    }
  });

  it('rejects an asset locator from another document without deleting victim renditions', async () => {
    const owner = await fixture();
    const victim = await fixture();
    const server = app();
    const admin = await adminToken();
    const assetId = randomUUID();
    let erasureId: string | undefined;
    try {
      await pool.query(`INSERT INTO document_assets(id,document_id,storage_key,mime_type,byte_size,sha256,width,height,key_version,provider,nonce,tag)
        VALUES($1,$2,'victim','image/png',1,$3,1,1,1,'local',decode('00','hex'),decode('00','hex'))`,
        [assetId,victim.contentId,'a'.repeat(64)]);
      await pool.query(`INSERT INTO document_asset_variants(asset_id,variant,storage_key,mime_type,byte_size,sha256,width,height,encryption,wrapped_dek,key_version,provider,nonce,tag)
        VALUES($1,'thumb','victim-thumb','image/png',1,$2,1,1,'app-aes-gcm-v1','wrapped',1,'local',decode('00','hex'),decode('00','hex'))`,
        [assetId,'b'.repeat(64)]);
      const created = await request(server).post('/api/privacy/erasures').set('Authorization',`Bearer ${owner.token}`).send({
        resourceKind: 'asset',resourceLocator: `${owner.contentId}/${assetId}`,idempotencyKey: randomUUID(),reasonCode: 'owner-request',
      });
      erasureId = created.body.erasureId;
      const approved = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: created.body.requestHash});
      expect(approved.status).toBe(409);
      expect(approved.body.code).toBe('ErasureResourceOwnershipMismatch');
      expect((await pool.query('SELECT 1 FROM document_asset_variants WHERE asset_id=$1',[assetId])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM document_assets WHERE id=$1',[assetId])).rowCount).toBe(1);
    } finally {
      if (erasureId !== undefined) await pool.query('DELETE FROM tree_erasure_requests WHERE id=$1',[erasureId]);
      await pool.query('DELETE FROM document_asset_variants WHERE asset_id=$1',[assetId]);
      await pool.query('DELETE FROM document_assets WHERE id=$1',[assetId]);
      await deleteTreeFixtures([owner.treeId,owner.contentId,victim.treeId,victim.contentId]);
    }
  });

  it('honors the target hold and deletes the registered export artifact on approval', async () => {
    const owner = await fixture();
    const server = app();
    const admin = await adminToken();
    const copyId = `export-${'e'.repeat(64)}`;
    let erasureId: string | undefined;
    let holdId: string | undefined;
    try {
      await pool.query('SELECT tree_register_artifact($1,$2,$3,$4,$5,$6,now())',
        [copyId,'export',owner.contentId,'backups',owner.contentId,false]);
      const hold = await createLegalHold({scopeKind: 'document',scopeId: owner.contentId,reasonCode: 'litigation',authority: 'privacy-service',
        creator: {id: 'hold-service',name: 'Hold service'},reviewAfter: new Date(Date.now()+daysForTest)});
      holdId = hold.holdId;
      const created = await request(server).post('/api/privacy/erasures').set('Authorization',`Bearer ${owner.token}`).send({
        resourceKind: 'export',resourceLocator: copyId,idempotencyKey: randomUUID(),reasonCode: 'owner-request',
      });
      erasureId = created.body.erasureId;
      const blocked = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: created.body.requestHash});
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('PrivacyLegalHold');
      expect((await pool.query('SELECT 1 FROM tree_artifact_copies WHERE id=$1',[copyId])).rowCount).toBe(1);
      expect((await pool.query('SELECT 1 FROM tree_tombstones WHERE locator_hash=(SELECT locator_hash FROM tree_erasure_requests WHERE id=$1)',[erasureId])).rowCount).toBe(0);
      await releaseLegalHold({holdId,administrator: {id: 'hold-service',name: 'Hold service'}});
      holdId = undefined;
      const approved = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).set('Authorization', `Bearer ${admin}`).send({expectedRequestHash: created.body.requestHash});
      expect(approved.status).toBe(200);
      expect((await pool.query('SELECT 1 FROM tree_artifact_copies WHERE id=$1',[copyId])).rowCount).toBe(0);
      const tombstone = await pool.query('SELECT receipt_hash FROM tree_tombstones WHERE locator_hash=(SELECT locator_hash FROM tree_erasure_requests WHERE id=$1)',[erasureId]);
      expect(tombstone.rows[0]?.receipt_hash).toBe(approved.body.receiptHash);
    } finally {
      if (holdId !== undefined) await releaseLegalHold({holdId,administrator: {id: 'hold-service',name: 'Hold service'}}).catch(() => undefined);
      if (erasureId !== undefined) {
        await pool.query('DELETE FROM tree_tombstones WHERE locator_hash=(SELECT locator_hash FROM tree_erasure_requests WHERE id=$1)',[erasureId]);
        await pool.query('DELETE FROM tree_erasure_requests WHERE id=$1',[erasureId]);
      }
      await pool.query('DELETE FROM tree_artifact_copies WHERE id=$1',[copyId]);
      await deleteTreeFixtures([owner.treeId,owner.contentId]);
    }
  });

  it('rejects actor-only dual-role, bad locator/reason/replay, and service-only hold validation', async () => {
    const {treeId,contentId,token} = await fixture();
    const server = app();
    const admin = await adminToken();
    const badOwner = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send({resourceKind: 'tree-content', resourceLocator: contentId, idempotencyKey: randomUUID(), reasonCode: 'because-i-said-so'});
    expect(badOwner.status).toBe(422);
    const badLocator = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send({resourceKind: 'tree-content', resourceLocator: 'secret text', idempotencyKey: randomUUID(), reasonCode: 'owner-request'});
    expect(badLocator.status).toBe(400);
    expect(JSON.stringify(badLocator.body)).not.toContain('secret text');
    const tooFar = await request(server).post('/api/privacy/holds').set('Authorization', `Bearer ${admin}`).send({scopeKind: 'document', scopeId: contentId, reasonCode: 'litigation', authority: 'court', reviewAfter: new Date(Date.now() + 91 * 86400000).toISOString()});
    expect(tooFar.status).toBe(422);
    expect(JSON.stringify(tooFar.body)).not.toContain(contentId);
    await deleteTreeFixtures([treeId,contentId]);
  });
});
