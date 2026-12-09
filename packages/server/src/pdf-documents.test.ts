import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {Server} from 'node:http';

import {afterAll, afterEach, beforeAll, describe, expect, it} from 'vitest';

import type {DocumentRole} from './auth-types.js';
import {createApi} from './api.js';
import {pool} from './db.js';
import {mintTestToken} from './test-auth.test-helpers.js';
import {TREE_ROUTE_COVERAGE} from './tree/route-coverage.js';

let httpServer: Server;
let baseUrl: string;
const createdDocumentIds: string[] = [];

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const app = createApi(
    {} as never,
    {} as never,
    {rateLimiter: {take: async () => true}},
  );
  httpServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  if (createdDocumentIds.length === 0) return;
  await pool.query('DELETE FROM documents WHERE id = ANY($1)', [
    createdDocumentIds.splice(0),
  ]);
});

afterAll(async () => {
  if (httpServer !== undefined) {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await pool.end();
});

async function scopeToken(
  role: DocumentRole,
  actor = {id: `pdf-${role}-${randomUUID()}`, name: 'PDF Test Actor'},
): Promise<string> {
  return mintTestToken({
    actor,
    bucket: 'default',
    prefix: '',
    role,
  });
}

async function documentToken(documentId: string): Promise<string> {
  return mintTestToken({
    actor: {id: `pdf-viewer-${randomUUID()}`, name: 'PDF Viewer'},
    bucket: 'default',
    documentId,
    prefix: '',
    role: 'viewer',
  });
}

async function createPdfDocument(
  role: DocumentRole,
  body: unknown,
  actor?: {id: string; name: string},
): Promise<Response> {
  return fetch(`${baseUrl}/api/pdf-documents`, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${await scopeToken(role, actor)}`,
      'content-type': 'application/json',
    },
    method: 'POST',
  });
}

async function rowsCreatedBy(actorId: string): Promise<number> {
  const result = await pool.query<{count: number}>(
    'SELECT count(*)::int AS count FROM documents WHERE created_by = $1',
    [actorId],
  );
  return result.rows[0]!.count;
}

describe('standalone PDF document route registration', () => {
  it('registers POST /api/pdf-documents with write capability and documents it', async () => {
    expect(TREE_ROUTE_COVERAGE).toContainEqual({
      method: 'POST',
      path: '/api/pdf-documents',
      documentIdFrom: 'body',
      capability: 'write',
    });

    const openApi = JSON.parse(await readFile(
      new URL('../../../docs/openapi.json', import.meta.url),
      'utf8',
    )) as {paths: Record<string, Record<string, unknown>>};
    expect(openApi.paths['/api/pdf-documents']?.post).toMatchObject({
      operationId: 'createPdfDocument',
    });
  });
});

describe.skipIf(!TEST_DATABASE_URL)('standalone PDF document HTTP routes', () => {
  it.each(['editor', 'owner'] as const)(
    'creates a plain document for an %s token without tree metadata',
    async (role) => {
      const actor = {id: `pdf-${role}-${randomUUID()}`, name: 'PDF Creator'};
      const title = `Standalone ${role} PDF ${randomUUID()}`;
      const response = await createPdfDocument(role, {title}, actor);

      expect(response.status).toBe(201);
      const created = await response.json() as {id: string; title: string};
      expect(created).toEqual({id: expect.any(String), title});
      expect(created.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      createdDocumentIds.push(created.id);

      await expect(pool.query(
        `SELECT bucket, title, octet_length(state) AS state_bytes,
                created_by, created_by_name
           FROM documents
          WHERE id = $1`,
        [created.id],
      )).resolves.toMatchObject({rows: [{
        bucket: 'default',
        title,
        state_bytes: 0,
        created_by: actor.id,
        created_by_name: actor.name,
      }]});
      // This schema names its tree metadata document_trees/document_nodes.
      // Both lookups must stay empty for a standalone document.
      await expect(pool.query(
        `SELECT
           (SELECT count(*)::int FROM document_trees WHERE document_id = $1) AS containers,
           (SELECT count(*)::int FROM document_nodes
             WHERE document_id = $1 OR content_document_id = $1) AS nodes`,
        [created.id],
      )).resolves.toMatchObject({rows: [{containers: 0, nodes: 0}]});

      const assets = await fetch(
        `${baseUrl}/api/documents/${created.id}/assets`,
        {headers: {authorization: `Bearer ${await documentToken(created.id)}`}},
      );
      expect(assets.status).toBe(200);
      expect(await assets.json()).toEqual({assets: []});
    },
  );

  it('rejects a viewer with 403 and inserts nothing', async () => {
    const title = `Viewer must not create ${randomUUID()}`;
    const response = await createPdfDocument('viewer', {title});

    expect(response.status).toBe(403);
    await expect(pool.query(
      'SELECT count(*)::int AS count FROM documents WHERE title = $1',
      [title],
    )).resolves.toMatchObject({rows: [{count: 0}]});
  });

  it.each([
    ['empty', '   '],
    ['overlong', 'x'.repeat(201)],
  ])('rejects an %s title with 400 and inserts nothing', async (_name, title) => {
    const actor = {id: `pdf-editor-${randomUUID()}`, name: 'PDF Creator'};
    const response = await createPdfDocument('editor', {title}, actor);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'title must be 1-200 characters',
    });
    expect(await rowsCreatedBy(actor.id)).toBe(0);
  });

  it('rejects tree and client-supplied ownership fields without inserting', async () => {
    const actor = {id: `pdf-editor-${randomUUID()}`, name: 'PDF Creator'};
    const response = await createPdfDocument('editor', {
      title: 'No tree or ownership overrides',
      kind: 'tree',
      templateId: 'client-template',
      createdBy: 'mallory',
      createdByName: 'Mallory',
      owner: 'mallory',
    }, actor);

    expect(response.status).toBe(400);
    expect(await rowsCreatedBy(actor.id)).toBe(0);
  });
});
