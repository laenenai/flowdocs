import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {Server} from 'node:http';

import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {PDFDocument} from 'pdf-lib';
import sharp from 'sharp';

import type {DocumentRole} from './auth-types.js';
import {createApi} from './api.js';
import {pool} from './db.js';
import {env} from './env.js';
import {mintTestToken} from './test-auth.test-helpers.js';
import {TREE_ROUTE_COVERAGE} from './tree/route-coverage.js';

let httpServer: Server;
let baseUrl: string;
const createdDocumentIds: string[] = [];
const defaultPdfFeatureEnabled = env.PDF_FEATURE_ENABLED;

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  env.PDF_FEATURE_ENABLED = true;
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

beforeEach(() => {
  env.PDF_FEATURE_ENABLED = true;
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

async function postAssetForTest(
  documentId: string,
  actor: {id: string; name: string},
  bytes: Buffer,
  contentType: string,
): Promise<Response> {
  return fetch(`${baseUrl}/api/documents/${documentId}/assets`, {
    body: new Uint8Array(bytes),
    headers: {
      authorization: `Bearer ${await mintTestToken({
        actor,
        bucket: 'default',
        documentId,
        prefix: '',
        role: 'editor',
      })}`,
      'content-type': contentType,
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

async function insertAsset(documentId: string, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO document_assets
       (id, document_id, storage_key, mime_type, byte_size, sha256, width,
        height, page_count, key_version, provider, nonce, tag)
     VALUES ($1, $2, $3, 'application/pdf', 4, $4, 612, 792, 3,
             1, 'local', $5, $6)`,
    [
      id,
      documentId,
      `pdf-documents-test/${id}`,
      randomUUID().replaceAll('-', '').padEnd(64, '0'),
      Buffer.alloc(12),
      Buffer.alloc(16),
    ],
  );
}

describe('standalone PDF document route registration', () => {
  it('defaults the PDF feature flag to false', () => {
    expect(defaultPdfFeatureEnabled).toBe(false);
  });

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

  it('rounds fractional PDF page dimensions for the integer asset row while retaining exact metadata', async () => {
    const actor = {id: `pdf-fractional-${randomUUID()}`, name: 'Fractional PDF'};
    const createdResponse = await createPdfDocument('editor', {
      title: `Fractional PDF ${randomUUID()}`,
    }, actor);
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json() as {id: string};
    createdDocumentIds.push(created.id);

    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612.5, 792.5]);
    page.setCropBox(10.25, 20.5, 600.625, 800.375);
    pdf.addPage([612.5, 792.5]);
    const uploadResponse = await fetch(
      `${baseUrl}/api/documents/${created.id}/assets`,
      {
        body: new Uint8Array(await pdf.save()),
        headers: {
          authorization: `Bearer ${await mintTestToken({
            actor,
            bucket: 'default',
            documentId: created.id,
            prefix: '',
            role: 'editor',
          })}`,
          'content-type': 'application/pdf',
        },
        method: 'POST',
      },
    );
    expect(uploadResponse.status).toBe(201);
    const uploaded = await uploadResponse.json() as {
      asset: {id: string; width: number; height: number; pageCount: number};
    };
    expect(uploaded.asset.width).toBe(601);
    expect(uploaded.asset.height).toBe(800);
    expect(uploaded.asset.pageCount).toBe(2);
    expect(Number.isInteger(uploaded.asset.width)).toBe(true);
    expect(Number.isInteger(uploaded.asset.height)).toBe(true);

    await expect(pool.query(
      `SELECT width, height, page_count, pdf_metadata
         FROM document_assets WHERE id = $1 AND document_id = $2`,
      [uploaded.asset.id, created.id],
    )).resolves.toMatchObject({rows: [{
      width: 601,
      height: 800,
      page_count: 2,
      pdf_metadata: {
        mediaBox: {x: 0, y: 0, width: 612.5, height: 792.5},
        cropBox: {x: 10.25, y: 20.5, width: 600.625, height: 800.375},
        rotation: 0,
        userUnit: 1,
      },
    }]});
  });

  it('does not expose document B assets to a viewer token scoped to document A', async () => {
    const documentAResponse = await createPdfDocument('editor', {
      title: `Asset list scope A ${randomUUID()}`,
    });
    const documentBResponse = await createPdfDocument('editor', {
      title: `Asset list scope B ${randomUUID()}`,
    });
    expect(documentAResponse.status).toBe(201);
    expect(documentBResponse.status).toBe(201);
    const documentA = await documentAResponse.json() as {id: string; title: string};
    const documentB = await documentBResponse.json() as {id: string; title: string};
    createdDocumentIds.push(documentA.id, documentB.id);
    const documentBAssetId = randomUUID();
    await insertAsset(documentB.id, documentBAssetId);

    const response = await fetch(
      `${baseUrl}/api/documents/${documentB.id}/assets`,
      {headers: {authorization: `Bearer ${await documentToken(documentA.id)}`}},
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      code: 'NoSuchKey',
      error: 'Document not found',
    });
  });

  it('excludes soft-deleted assets while listing live assets for a document viewer', async () => {
    const createdResponse = await createPdfDocument('editor', {
      title: `Asset list soft deletion ${randomUUID()}`,
    });
    expect(createdResponse.status).toBe(201);
    const created = await createdResponse.json() as {id: string; title: string};
    createdDocumentIds.push(created.id);
    const liveAssetId = randomUUID();
    const deletedAssetId = randomUUID();
    await insertAsset(created.id, liveAssetId);
    await insertAsset(created.id, deletedAssetId);
    await expect(pool.query(
      `UPDATE document_assets
          SET deleted_at = now()
        WHERE id = $1 AND document_id = $2
        RETURNING id`,
      [deletedAssetId, created.id],
    )).resolves.toMatchObject({rows: [{id: deletedAssetId}]});

    const response = await fetch(
      `${baseUrl}/api/documents/${created.id}/assets`,
      {headers: {authorization: `Bearer ${await documentToken(created.id)}`}},
    );

    expect(response.status).toBe(200);
    const body = await response.json() as {
      assets: Array<{id: string; documentId: string}>;
    };
    expect(body.assets).toHaveLength(1);
    expect(body.assets[0]).toMatchObject({id: liveAssetId, documentId: created.id});
    expect(body.assets).not.toContainEqual(expect.objectContaining({id: deletedAssetId}));
  });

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

  it('gates only new PDF work while disabled and preserves downloads and images', async () => {
    const actor = {id: `pdf-kill-switch-${randomUUID()}`, name: 'Kill Switch Tester'};
    const documentResponse = await createPdfDocument('editor', {
      title: `Kill switch ${randomUUID()}`,
    }, actor);
    expect(documentResponse.status).toBe(201);
    const document = await documentResponse.json() as {id: string};
    createdDocumentIds.push(document.id);

    const pdf = await PDFDocument.create();
    pdf.addPage([612, 792]);
    const pdfBytes = Buffer.from(await pdf.save());
    env.PDF_FEATURE_ENABLED = false;
    const denied = await postAssetForTest(
      document.id,
      actor,
      pdfBytes,
      'application/octet-stream',
    );
    expect(denied.status).toBe(503);
    await expect(denied.json()).resolves.toEqual({
      code: 'PdfFeatureDisabled',
      error: 'PDF feature is disabled',
    });
    await expect(pool.query(
      'SELECT count(*)::int AS count FROM document_assets WHERE document_id = $1',
      [document.id],
    )).resolves.toMatchObject({rows: [{count: 0}]});

    const image = await sharp({
      create: {
        width: 1,
        height: 1,
        channels: 3,
        background: {r: 10, g: 20, b: 30},
      },
    }).png().toBuffer();
    const imageResponse = await postAssetForTest(
      document.id,
      actor,
      image,
      'image/png',
    );
    expect(imageResponse.status).toBe(201);

    env.PDF_FEATURE_ENABLED = true;
    const enabled = await postAssetForTest(
      document.id,
      actor,
      pdfBytes,
      'application/pdf',
    );
    expect(enabled.status).toBe(201);
    const uploaded = await enabled.json() as {asset: {id: string}};

    env.PDF_FEATURE_ENABLED = false;
    const download = await fetch(
      `${baseUrl}/api/documents/${document.id}/assets/${uploaded.asset.id}`,
      {headers: {authorization: `Bearer ${await documentToken(document.id)}`}},
    );
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toBe('attachment');
    expect(download.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await download.arrayBuffer())).toEqual(pdfBytes);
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
