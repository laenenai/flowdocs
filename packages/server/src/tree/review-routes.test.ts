import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';

import express from 'express';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {mintTestToken} from '../test-auth.test-helpers.js';
import {pool} from '../db.js';
import {HttpError} from '../types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {TREE_ROUTE_COVERAGE} from './route-coverage.js';
import {mountTreeReviewRoutes} from './review-routes.js';
import {mountTreeRoutes} from './routes.js';
import {
  createReviewHarness,
  reviewAuthor,
  reviewManifest,
} from './review.test-helpers.js';
import type {ReviewFixture} from './review.test-helpers.js';

const harness = createReviewHarness('review-routes');

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup();
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

type TestResponse = {status: number; body: any};

function app(): express.Express {
  const instance = express();
  instance.use(express.json({limit: '16kb'}));
  const bus = new MemoryTreeEventBus();
  mountTreeRoutes(instance, {bus});
  mountTreeReviewRoutes(instance, {bus});
  instance.use(
    (
      error: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      const status = error instanceof HttpError ? error.status : 500;
      const generic = status === 500;
      res.status(status).json({
        code: generic
          ? 'InternalError'
          : (error as HttpError).code ?? 'BadRequest',
        error: generic
          ? 'Internal server error'
          : (error as Error).message,
      });
    },
  );
  return instance;
}

async function call(
  server: express.Express,
  method: 'GET' | 'POST',
  path: string,
  token: string | undefined,
  body?: unknown,
): Promise<TestResponse> {
  const listener = server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => listener.once('listening', resolve));
  try {
    const address = listener.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : {'content-type': 'application/json'}),
        ...(token === undefined ? {} : {authorization: token}),
      },
      ...(body === undefined ? {} : {body: JSON.stringify(body)}),
    });
    return {status: response.status, body: await response.json()};
  } finally {
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
}

async function tokenFor(
  treeId: string,
  role: 'owner' | 'editor' | 'reviewer' | 'viewer' = 'owner',
  bucket = 'default',
  name: string = role,
): Promise<string> {
  return `Bearer ${await mintTestToken({
    actor: {id: name, name},
    bucket,
    prefix: '',
    role,
    treeGrants: [{treeId, bucket, prefix: '', role}],
  })}`;
}

async function tokenPair(
  treeId: string,
  topRole: 'owner' | 'editor' | 'reviewer' | 'viewer',
  grantRole: 'owner' | 'editor' | 'reviewer' | 'viewer',
  name: string,
): Promise<string> {
  return `Bearer ${await mintTestToken({
    actor: {id: name, name},
    bucket: 'default',
    prefix: '',
    role: topRole,
    treeGrants: [{treeId, bucket: 'default', prefix: '', role: grantRole}],
  })}`;
}

async function plainDocument(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO documents(id, bucket, key, title) VALUES($1, 'default', $2, 'Plain')`,
    [id, `review-routes/plain/${id}`],
  );
  return id;
}

describe.skipIf(!TEST_DATABASE_URL)('tree review routes', () => {
  it('mounts exactly the documented review routes', () => {
    for (const [method, path] of [
      ['GET', '/api/documents/:id/tree/metadata'],
      ['GET', '/api/documents/:id/tree/requirements'],
      ['POST', '/api/documents/:id/tree/sections/:nodeId/submit'],
      ['POST', '/api/documents/:id/tree/sections/:nodeId/accept'],
      ['POST', '/api/documents/:id/tree/sections/:nodeId/return'],
      ['POST', '/api/documents/:id/tree/sections/:nodeId/reopen'],
      ['POST', '/api/documents/:id/tree/sections/:nodeId/blocks/:blockId/lock'],
      ['POST', '/api/documents/:id/tree/accept'],
      ['POST', '/api/documents/:id/tree/return'],
      ['POST', '/api/documents/:id/tree/reopen'],
    ] as const) {
      expect(
        TREE_ROUTE_COVERAGE.some(
          (entry) => entry.method === method && entry.path === path,
        ),
        `${method} ${path}`,
      ).toBe(true);
    }
  });

  it('returns tree metadata for a tree id and resolves a content id', async () => {
    const tree = await harness.newTree();
    const server = app();
    const token = await tokenFor(tree.documentId);
    const key = await pool.query<{key: string}>(
      `SELECT key FROM documents WHERE id = $1`,
      [tree.documentId],
    );

    const direct = await call(
      server,
      'GET',
      `/api/documents/${tree.documentId}/tree/metadata`,
      token,
    );
    expect(direct.status, JSON.stringify(direct.body)).toBe(200);
    expect(direct.body).toEqual({
      id: tree.documentId,
      bucket: 'default',
      key: key.rows[0]!.key,
      kind: 'tree',
      contentDocumentId: null,
    });

    const content = await call(
      server,
      'GET',
      `/api/documents/${tree.contentDocumentId}/tree/metadata`,
      token,
    );
    expect(content.status, JSON.stringify(content.body)).toBe(200);
    expect(content.body).toMatchObject({
      id: tree.documentId,
      kind: 'tree',
      contentDocumentId: tree.contentDocumentId,
    });
  });

  it('404s metadata for a non-tree or out-of-scope document', async () => {
    const tree = await harness.newTree();
    const server = app();
    const plain = await plainDocument();
    try {
      const notTree = await call(
        server,
        'GET',
        `/api/documents/${plain}/tree/metadata`,
        await tokenFor(tree.documentId),
      );
      expect(notTree.status).toBe(404);
      const outOfScope = await call(
        server,
        'GET',
        `/api/documents/${tree.documentId}/tree/metadata`,
        await tokenFor(tree.documentId, 'owner', 'other'),
      );
      expect(outOfScope.status).toBe(404);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [plain]);
    }
  });

  it('projects requirements and rejects unknown body fields', async () => {
    const tree = await harness.newTree();
    const server = app();
    const token = await tokenFor(tree.documentId);
    const requirements = await call(
      server,
      'GET',
      `/api/documents/${tree.documentId}/tree/requirements`,
      token,
    );
    expect(requirements.status, JSON.stringify(requirements.body)).toBe(200);
    expect(requirements.body.sections[0]?.blocks[0]?.blockKey).toBe('summary');
    expect(requirements.body.allowedActions).not.toContain('submit');

    const unknown = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/submit`,
      token,
      {expectedDigest: 'sha256:deadbeef', unexpected: true},
    );
    expect(unknown.status).toBe(422);
    expect(unknown.body.code).toBe('InvalidRequest');
  });

  it('returns 404 for a missing section and 409 for a stale digest', async () => {
    const tree = await harness.newTree();
    const server = app();
    const token = await tokenFor(tree.documentId);
    const missing = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${randomUUID()}/accept`,
      token,
      {expectedDigest: 'sha256:deadbeef'},
    );
    expect(missing.status).toBe(404);

    await harness.setSummary(tree, 'Ready for review');
    const stale = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/submit`,
      token,
      {expectedDigest: 'sha256:deadbeef'},
    );
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('SectionChanged');
  });

  it('uses the canonical grant, not the top-level role, for submit', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    const server = app();
    const digest = await harness.digest(tree);

    const reviewerGrant = await tokenPair(
      tree.documentId,
      'owner',
      'reviewer',
      'Owner With Reviewer Grant',
    );
    const denied = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/submit`,
      reviewerGrant,
      {expectedDigest: digest},
    );
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('EditDenied');

    const editorGrant = await tokenPair(
      tree.documentId,
      'viewer',
      'editor',
      'Viewer With Editor Grant',
    );
    const submitted = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/submit`,
      editorGrant,
      {expectedDigest: digest},
    );
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body.state).toBe('submitted');
  });

  it('returns 403 when the submitter accepts their own section', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    const server = app();
    const token = await tokenFor(tree.documentId, 'owner', 'default', 'Owner');
    const digest = await harness.digest(tree);
    const submitted = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/submit`,
      token,
      {expectedDigest: digest},
    );
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    const accepted = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/accept`,
      token,
      {expectedDigest: digest},
    );
    expect(accepted.status).toBe(403);
    expect(accepted.body.code).toBe('SelfApproval');
  });

  it('uses the canonical grant, not the top-level role, to accept', async () => {
    const server = app();

    const positive = await harness.newTree();
    await harness.setSummary(positive, 'Canonical reviewer accepts');
    const positiveEditor = await tokenPair(
      positive.documentId,
      'editor',
      'editor',
      'Positive Editor',
    );
    await call(
      server,
      'POST',
      `/api/documents/${positive.documentId}/tree/sections/${positive.overviewNodeId}/submit`,
      positiveEditor,
      {expectedDigest: await harness.digest(positive)},
    );
    const canonicalReviewer = await tokenPair(
      positive.documentId,
      'owner',
      'reviewer',
      'Owner With Reviewer Grant',
    );
    const accepted = await call(
      server,
      'POST',
      `/api/documents/${positive.documentId}/tree/sections/${positive.overviewNodeId}/accept`,
      canonicalReviewer,
      {expectedDigest: await harness.digest(positive)},
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.state).toBe('accepted');

    const negative = await harness.newTree();
    await harness.setSummary(negative, 'Canonical viewer cannot accept');
    const negativeEditor = await tokenPair(
      negative.documentId,
      'editor',
      'editor',
      'Negative Editor',
    );
    await call(
      server,
      'POST',
      `/api/documents/${negative.documentId}/tree/sections/${negative.overviewNodeId}/submit`,
      negativeEditor,
      {expectedDigest: await harness.digest(negative)},
    );
    const canonicalViewer = await tokenPair(
      negative.documentId,
      'owner',
      'viewer',
      'Owner With Viewer Grant',
    );
    const denied = await call(
      server,
      'POST',
      `/api/documents/${negative.documentId}/tree/sections/${negative.overviewNodeId}/accept`,
      canonicalViewer,
      {expectedDigest: await harness.digest(negative)},
    );
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('ReviewDenied');
  });

  it('accepts a section submitted by another actor and exposes a reviewer token', async () => {
    const tree = await harness.newTree();
    await harness.setSummary(tree, 'Ready for review');
    const server = app();
    const editorToken = await tokenFor(tree.documentId, 'editor', 'default', 'Editor');
    const reviewerToken = await tokenFor(
      tree.documentId,
      'reviewer',
      'default',
      'Reviewer',
    );
    const digest = await harness.digest(tree);
    const submitted = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/submit`,
      editorToken,
      {expectedDigest: digest},
    );
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    const accepted = await call(
      server,
      'POST',
      `/api/documents/${tree.documentId}/tree/sections/${tree.overviewNodeId}/accept`,
      reviewerToken,
      {expectedDigest: digest, reason: 'Looks good'},
    );
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.state).toBe('accepted');
    expect(accepted.body.latestSignoff.reason).toBe('Looks good');
  });
});
