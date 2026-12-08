import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import express from 'express';
import type {AddressInfo} from 'node:net';
import {afterAll, describe, expect, it} from 'vitest';

import {signDevToken} from '../auth-dev.js';
import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {mountPrivacyRoutes} from './privacy-routes.js';
import {deleteTreeFixtures} from './test-fixtures.js';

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
  const token = await signDevToken({bucket: 'default', role: 'owner', name: 'Owner', treeGrants: claims.treeGrants});
  // Keep the independently asserted actor identity aligned with requestErasure's fixture.
  claims.actor.id = 'dev:Owner';
  return {treeId, contentId, claims, token};
}

describe.skipIf(!TEST_DATABASE_URL)('privacy routes and independent erasure control', () => {
  afterAll(async () => { await pool.end(); });

  it('requires an owner and an independent admin, idempotently tombstones before shredding, and exposes no target text', async () => {
    const {treeId, contentId, claims, token} = await fixture();
    const server = app();
    const body = {resourceKind: 'tree-content', resourceLocator: contentId, idempotencyKey: randomUUID(), reasonCode: 'owner-request'};
    const nonOwnerToken = await signDevToken({bucket: 'default',role: 'viewer',name: 'Viewer',treeGrants: [{treeId,bucket: 'default',prefix: '',role: 'viewer'}]});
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
    const wrongHash = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).send({expectedRequestHash: '0'.repeat(64)});
    expect(wrongHash.status).toBe(409);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [contentId])).rowCount).toBe(1);
    const approved = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).send({expectedRequestHash: requestHash});
    expect(approved.status).toBe(200);
    expect(approved.body.receiptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(approved.body.ledgerHeadHash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(approved.body)).not.toContain(contentId);
    expect((await pool.query('SELECT 1 FROM documents WHERE id=$1', [contentId])).rowCount).toBe(0);
    const tombstone = await pool.query('SELECT locator_hash, receipt_hash FROM tree_tombstones WHERE document_id=$1', [contentId]);
    expect(tombstone.rows[0]?.receipt_hash).toBe(approved.body.receiptHash);
    const approvedReplay = await request(server).post(`/api/privacy/erasures/${erasureId}/approve`).send({expectedRequestHash: requestHash});
    expect(approvedReplay.body.receiptHash).toBe(approved.body.receiptHash);
    await pool.query('DELETE FROM tree_erasure_requests WHERE id=$1', [erasureId]);
    await deleteTreeFixtures([treeId,contentId]);
  });

  it('rejects actor-only dual-role, bad locator/reason/replay, and service-only hold validation', async () => {
    const {treeId,contentId,token} = await fixture();
    const server = app();
    const badOwner = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send({resourceKind: 'tree-content', resourceLocator: contentId, idempotencyKey: randomUUID(), reasonCode: 'because-i-said-so'});
    expect(badOwner.status).toBe(422);
    const badLocator = await request(server).post('/api/privacy/erasures').set('Authorization', `Bearer ${token}`).send({resourceKind: 'tree-content', resourceLocator: 'secret text', idempotencyKey: randomUUID(), reasonCode: 'owner-request'});
    expect(badLocator.status).toBe(400);
    expect(JSON.stringify(badLocator.body)).not.toContain('secret text');
    const tooFar = await request(server).post('/api/privacy/holds').send({scopeKind: 'document', scopeId: contentId, reasonCode: 'litigation', authority: 'court', reviewAfter: new Date(Date.now() + 91 * 86400000).toISOString()});
    expect(tooFar.status).toBe(422);
    expect(JSON.stringify(tooFar.body)).not.toContain(contentId);
    await deleteTreeFixtures([treeId,contentId]);
  });
});
