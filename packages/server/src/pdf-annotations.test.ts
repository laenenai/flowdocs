import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import type {Server} from 'node:http';

import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

import type {DocumentRole} from './auth-types.js';
import {createApi} from './api.js';
import {env} from './env.js';
import {pool} from './db.js';
import {mintTestToken} from './test-auth.test-helpers.js';

type Annotation = {
  id: string;
  assetId: string;
  page: number;
  kind: string;
  geometry: Record<string, unknown>;
  quote: string;
  style: Record<string, unknown>;
  authorId: string;
  createdAt: string;
  updatedAt: string;
};

type Fixture = {
  documentId: string;
  otherDocumentId: string;
  assetId: string;
  otherAssetId: string;
  foreignAssetId: string;
};

let httpServer: Server;
let baseUrl: string;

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

afterAll(async () => {
  if (httpServer !== undefined) {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => (error ? reject(error) : resolve()));
    });
  }
  await pool.end();
});

async function insertDocument(id: string): Promise<void> {
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title)
     VALUES ($1, 'default', $2, 'PDF annotations')`,
    [id, `contracts/pdf-annotations/${id}`],
  );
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
      `pdf-annotations-test/${id}`,
      randomUUID().replaceAll('-', '').padEnd(64, '0'),
      Buffer.alloc(12),
      Buffer.alloc(16),
    ],
  );
}

async function insertImageAsset(documentId: string, id: string): Promise<void> {
  await pool.query(
    `INSERT INTO document_assets
       (id, document_id, storage_key, mime_type, byte_size, sha256, width,
        height, key_version, provider, nonce, tag)
     VALUES ($1, $2, $3, 'image/png', 3, $4, 1, 1,
             1, 'local', $5, $6)`,
    [
      id,
      documentId,
      `pdf-annotations-image-test/${id}`,
      randomUUID().replaceAll('-', '').padEnd(64, '0'),
      Buffer.alloc(12),
      Buffer.alloc(16),
    ],
  );
}

async function withFixture(
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const fixture = {
    documentId: randomUUID(),
    otherDocumentId: randomUUID(),
    assetId: randomUUID(),
    otherAssetId: randomUUID(),
    foreignAssetId: randomUUID(),
  };
  await insertDocument(fixture.documentId);
  await insertDocument(fixture.otherDocumentId);
  try {
    await Promise.all([
      insertAsset(fixture.documentId, fixture.assetId),
      insertAsset(fixture.documentId, fixture.otherAssetId),
      insertAsset(fixture.otherDocumentId, fixture.foreignAssetId),
    ]);
    await run(fixture);
  } finally {
    await pool.query('DELETE FROM documents WHERE id = ANY($1)', [
      [fixture.documentId, fixture.otherDocumentId],
    ]);
  }
}

async function token(
  role: DocumentRole,
  documentId: string,
  actor = {id: 'author-1', name: 'Annotation Author'},
): Promise<string> {
  return mintTestToken({
    actor,
    bucket: 'default',
    documentId,
    prefix: 'contracts/',
    role,
  });
}

async function request(
  method: string,
  path: string,
  role: DocumentRole,
  documentId: string,
  body?: unknown,
  actor?: {id: string; name: string},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token(role, documentId, actor)}`,
      ...(body === undefined ? {} : {'content-type': 'application/json'}),
    },
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
}

function annotationsPath(fixture: Fixture, assetId = fixture.assetId): string {
  return `/api/documents/${fixture.documentId}/assets/${assetId}/annotations`;
}

function annotationPath(
  fixture: Fixture,
  annotationId: string,
  assetId = fixture.assetId,
): string {
  return `${annotationsPath(fixture, assetId)}/${annotationId}`;
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    page: 1,
    kind: 'highlight',
    geometry: {quads: [{x: 10, y: 20, w: 100, h: 12}]},
    quote: 'selected text',
    style: {color: '#ffff00'},
    ...overrides,
  };
}

const ARCHIVE_DURABILITY_REJECTS = [
  ['a control-character quote', {quote: 'unsafe\u0001quote'}],
  [
    'a nested constructor style key',
    {style: JSON.parse('{"safe":{"nested":{"constructor":true}}}')},
  ],
] as const;

async function createAnnotation(
  fixture: Fixture,
  body: Record<string, unknown> = validBody(),
  role: DocumentRole = 'commenter',
  actor?: {id: string; name: string},
): Promise<Response> {
  return request(
    'POST',
    annotationsPath(fixture),
    role,
    fixture.documentId,
    body,
    actor,
  );
}

async function listAnnotations(
  fixture: Fixture,
  role: DocumentRole = 'viewer',
  assetId = fixture.assetId,
): Promise<Annotation[]> {
  const response = await request(
    'GET',
    annotationsPath(fixture, assetId),
    role,
    fixture.documentId,
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as {annotations: Annotation[]}).annotations;
}

beforeEach(() => {
  env.PDF_FEATURE_ENABLED = true;
});

describe.skipIf(!TEST_DATABASE_URL)('PDF annotation HTTP routes', () => {
  it('rejects annotation mutations with 503 while disabled but keeps reads available', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      expect(created.status).toBe(201);
      const annotation = (await created.json()) as Annotation;

      env.PDF_FEATURE_ENABLED = false;
      for (const [method, path, body] of [
        ['POST', annotationsPath(fixture), validBody()],
        ['PATCH', annotationPath(fixture, annotation.id), {quote: 'disabled edit'}],
        ['DELETE', annotationPath(fixture, annotation.id), undefined],
      ] as const) {
        const response = await request(
          method,
          path,
          'commenter',
          fixture.documentId,
          body,
        );
        expect(response.status).toBe(503);
        await expect(response.json()).resolves.toMatchObject({
          code: 'PdfFeatureDisabled',
        });
      }

      expect(await listAnnotations(fixture)).toEqual([annotation]);
      await expect(pool.query(
        'SELECT quote, deleted_at FROM pdf_annotations WHERE id = $1',
        [annotation.id],
      )).resolves.toMatchObject({
        rows: [{quote: 'selected text', deleted_at: null}],
      });
    });
  });

  it('lets a viewer list but rejects every viewer mutation with 403', async () => {
    await withFixture(async (fixture) => {
      expect(await listAnnotations(fixture)).toEqual([]);
      const created = await createAnnotation(fixture);
      expect(created.status).toBe(201);
      const annotation = (await created.json()) as Annotation;

      const viewerCreate = await createAnnotation(fixture, validBody(), 'viewer');
      expect(viewerCreate.status).toBe(403);
      const viewerPatch = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'viewer',
        fixture.documentId,
        {quote: 'viewer edit'},
      );
      expect(viewerPatch.status).toBe(403);
      const viewerDelete = await request(
        'DELETE',
        annotationPath(fixture, annotation.id),
        'viewer',
        fixture.documentId,
      );
      expect(viewerDelete.status).toBe(403);

      expect((await listAnnotations(fixture))[0]?.quote).toBe('selected text');
      await expect(pool.query(
        'SELECT deleted_at FROM pdf_annotations WHERE id = $1',
        [annotation.id],
      )).resolves.toMatchObject({rows: [{deleted_at: null}]});
    });
  });

  it('stamps the verified actor, ignores client authorId, and round-trips patches', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(
        fixture,
        validBody({authorId: 'mallory', id: 'client-controlled'}),
      );
      expect(created.status).toBe(201);
      const annotation = (await created.json()) as Annotation;
      expect(annotation).toMatchObject({
        assetId: fixture.assetId,
        authorId: 'author-1',
        page: 1,
        kind: 'highlight',
        geometry: validBody().geometry,
        quote: 'selected text',
        style: {color: '#ffff00'},
      });
      expect(annotation.id).not.toBe('client-controlled');
      expect(new Date(annotation.createdAt).toISOString()).toBe(annotation.createdAt);
      expect(new Date(annotation.updatedAt).toISOString()).toBe(annotation.updatedAt);

      const patched = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'commenter',
        fixture.documentId,
        {
          page: 2,
          kind: 'ink',
          geometry: {points: [{x: 1.5, y: 2.5}, {x: 3, y: 4}]},
          quote: 'revised',
          style: {color: '#123456', width: 2},
          authorId: 'mallory',
        },
      );
      expect(patched.status).toBe(200);
      expect(await patched.json()).toMatchObject({
        id: annotation.id,
        authorId: 'author-1',
        page: 2,
        kind: 'ink',
        geometry: {points: [{x: 1.5, y: 2.5}, {x: 3, y: 4}]},
        quote: 'revised',
        style: {color: '#123456', width: 2},
      });
      expect(await listAnnotations(fixture)).toHaveLength(1);
    });
  });

  it('accepts CRLF, LF, and tab in quotes on create and patch', async () => {
    await withFixture(async (fixture) => {
      const createdQuote = 'created first\r\nsecond\nthird\tcolumn';
      const created = await createAnnotation(fixture, validBody({quote: createdQuote}));
      expect(created.status).toBe(201);
      const annotation = (await created.json()) as Annotation;
      expect(annotation.quote).toBe(createdQuote);

      const patchedQuote = 'patched first\r\nsecond\nthird\tcolumn';
      const patched = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'commenter',
        fixture.documentId,
        {quote: patchedQuote},
      );
      expect(patched.status).toBe(200);
      await expect(patched.json()).resolves.toMatchObject({quote: patchedQuote});
      expect((await listAnnotations(fixture))[0]?.quote).toBe(patchedQuote);
    });
  });

  it.each([
    ['non-finite quad', validBody({geometry: {quads: [{x: Number.NaN, y: 0, w: 1, h: 1}]}}), 400],
    ['unknown kind', validBody({kind: 'squiggle'}), 400],
    ['negative page', validBody({page: -1}), 400],
    ['oversized page', validBody({page: 2_147_483_648}), 400],
    ['page beyond page_count', validBody({page: 3}), 400],
    ['more than 256 quads', validBody({geometry: {quads: Array.from({length: 10_000}, () => ({x: 0, y: 0, w: 1, h: 1}))}}), 413],
    ['quote above 8 KiB', validBody({quote: 'é'.repeat(4097)}), 413],
    ['non-object style', validBody({style: []}), 400],
  ])('rejects %s without storing an annotation', async (_name, body, status) => {
    await withFixture(async (fixture) => {
      const response = await createAnnotation(fixture, body);
      expect(response.status).toBe(status);
      expect(await listAnnotations(fixture)).toEqual([]);
      await expect(pool.query(
        'SELECT count(*)::int AS count FROM pdf_annotations WHERE document_id = $1',
        [fixture.documentId],
      )).resolves.toMatchObject({rows: [{count: 0}]});
    });
  });

  it.each(ARCHIVE_DURABILITY_REJECTS)(
    'rejects creation with %s using a typed 400 and stores nothing',
    async (_name, body) => {
      await withFixture(async (fixture) => {
        const response = await createAnnotation(fixture, validBody(body));
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          code: 'PdfAnnotationInvalid',
        });
        expect(await listAnnotations(fixture)).toEqual([]);
      });
    },
  );

  it('returns 404 for list/create on an image asset and stores nothing', async () => {
    await withFixture(async (fixture) => {
      const imageAssetId = randomUUID();
      await insertImageAsset(fixture.documentId, imageAssetId);
      const path = annotationsPath(fixture, imageAssetId);

      const listed = await request('GET', path, 'viewer', fixture.documentId);
      const created = await request(
        'POST',
        path,
        'commenter',
        fixture.documentId,
        validBody(),
      );

      expect([listed.status, created.status]).toEqual([404, 404]);
      await expect(pool.query(
        'SELECT count(*)::int AS count FROM pdf_annotations WHERE document_id = $1',
        [fixture.documentId],
      )).resolves.toMatchObject({rows: [{count: 0}]});
    });
  });

  it.each([
    ['page beyond page_count', {page: 3}],
    ['non-finite quad', {geometry: {quads: [{x: Number.NaN, y: 0, w: 1, h: 1}]}}],
  ])('rejects a patch with %s without mutating the annotation', async (_name, patch) => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      expect(created.status).toBe(201);
      const annotation = (await created.json()) as Annotation;

      const response = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'commenter',
        fixture.documentId,
        patch,
      );
      expect(response.status).toBe(400);
      expect(await listAnnotations(fixture)).toEqual([annotation]);
    });
  });

  it.each(ARCHIVE_DURABILITY_REJECTS)(
    'rejects a patch with %s using a typed 400 without mutation',
    async (_name, body) => {
      await withFixture(async (fixture) => {
        const created = await createAnnotation(fixture);
        expect(created.status).toBe(201);
        const annotation = (await created.json()) as Annotation;
        const response = await request(
          'PATCH',
          annotationPath(fixture, annotation.id),
          'commenter',
          fixture.documentId,
          body,
        );
        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          code: 'PdfAnnotationInvalid',
        });
        expect(await listAnnotations(fixture)).toEqual([annotation]);
      });
    },
  );

  it('keeps documentId, assetId, and authorId immutable while applying mutable patch fields', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      expect(created.status).toBe(201);
      const annotation = (await created.json()) as Annotation;

      const response = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'commenter',
        fixture.documentId,
        {
          documentId: fixture.otherDocumentId,
          assetId: fixture.otherAssetId,
          authorId: 'mallory',
          quote: 'only this quote changed',
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: annotation.id,
        assetId: fixture.assetId,
        authorId: 'author-1',
        quote: 'only this quote changed',
      });
      await expect(pool.query(
        `SELECT document_id, asset_id, author_id, quote
           FROM pdf_annotations WHERE id = $1`,
        [annotation.id],
      )).resolves.toMatchObject({rows: [{
        document_id: fixture.documentId,
        asset_id: fixture.assetId,
        author_id: 'author-1',
        quote: 'only this quote changed',
      }]});
    });
  });

  it('does not expose or mutate an asset A annotation through asset B or another document', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      const annotation = (await created.json()) as Annotation;
      expect(created.status).toBe(201);

      // Listing another valid asset cannot disclose asset A's annotations.
      expect(await listAnnotations(fixture, 'viewer', fixture.otherAssetId)).toEqual([]);
      for (const path of [
        annotationPath(fixture, annotation.id, fixture.otherAssetId),
        `/api/documents/${fixture.otherDocumentId}/assets/${fixture.foreignAssetId}/annotations/${annotation.id}`,
      ]) {
        const documentId = path.includes(fixture.otherDocumentId)
          ? fixture.otherDocumentId
          : fixture.documentId;
        const patched = await request('PATCH', path, 'editor', documentId, {quote: 'stolen'});
        expect(patched.status).toBe(404);
        const deleted = await request('DELETE', path, 'editor', documentId);
        expect(deleted.status).toBe(404);
      }
      expect((await listAnnotations(fixture))[0]?.quote).toBe('selected text');
    });
  });

  it('rejects non-author commenter patch/delete but permits an editor', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      const annotation = (await created.json()) as Annotation;
      const otherCommenter = {id: 'commenter-2', name: 'Other Commenter'};

      for (const method of ['PATCH', 'DELETE']) {
        const response = await request(
          method,
          annotationPath(fixture, annotation.id),
          'commenter',
          fixture.documentId,
          method === 'PATCH' ? {quote: 'not mine'} : undefined,
          otherCommenter,
        );
        expect(response.status).toBe(403);
      }
      expect((await listAnnotations(fixture))[0]?.quote).toBe('selected text');

      const patched = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'editor',
        fixture.documentId,
        {quote: 'editor edit'},
        {id: 'editor-1', name: 'Editor'},
      );
      expect(patched.status).toBe(200);
      expect((await patched.json()).authorId).toBe('author-1');
      const deleted = await request(
        'DELETE',
        annotationPath(fixture, annotation.id),
        'editor',
        fixture.documentId,
        undefined,
        {id: 'editor-1', name: 'Editor'},
      );
      expect(deleted.status).toBe(204);
    });
  });

  it('soft-deletes the row and hides it from list and subsequent lookups', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      const annotation = (await created.json()) as Annotation;
      const deleted = await request(
        'DELETE',
        annotationPath(fixture, annotation.id),
        'commenter',
        fixture.documentId,
      );
      expect(deleted.status).toBe(204);
      expect(await listAnnotations(fixture)).toEqual([]);

      const row = await pool.query<{deleted_at: Date | null}>(
        'SELECT deleted_at FROM pdf_annotations WHERE id = $1',
        [annotation.id],
      );
      expect(row.rows[0]?.deleted_at).toBeInstanceOf(Date);
      const patched = await request(
        'PATCH',
        annotationPath(fixture, annotation.id),
        'editor',
        fixture.documentId,
        {quote: 'resurrect'},
      );
      expect(patched.status).toBe(404);
      const deletedAgain = await request(
        'DELETE',
        annotationPath(fixture, annotation.id),
        'editor',
        fixture.documentId,
      );
      expect(deletedAgain.status).toBe(404);
    });
  });

  it('cross-checks PDF comment document, asset, existence, and page before insert', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      const annotation = (await created.json()) as Annotation;

      const comment = async (
        documentId: string,
        assetId: string,
        page: number,
        annotationId = annotation.id,
      ) => request(
        'POST',
        `/api/documents/${documentId}/comments`,
        'commenter',
        documentId,
        {
          body: 'PDF thread',
          assetId,
          annotationId,
          page,
        },
      );

      const missing = await comment(fixture.documentId, fixture.assetId, 1, 'missing');
      expect(missing.status).toBe(404);
      const wrongAsset = await comment(fixture.documentId, fixture.otherAssetId, 1);
      expect(wrongAsset.status).toBe(404);
      const wrongDocument = await comment(fixture.otherDocumentId, fixture.foreignAssetId, 1);
      expect(wrongDocument.status).toBe(404);
      const mismatch = await comment(fixture.documentId, fixture.assetId, 2);
      expect(mismatch.status).toBe(422);
      await expect(mismatch.json()).resolves.toMatchObject({
        code: 'PdfAnnotationPageMismatch',
      });

      const threadsBefore = await request(
        'GET',
        `/api/documents/${fixture.documentId}/comments`,
        'viewer',
        fixture.documentId,
      );
      expect((await threadsBefore.json()).threads).toEqual([]);

      const accepted = await comment(fixture.documentId, fixture.assetId, 1);
      expect(accepted.status).toBe(201);
      expect((await accepted.json()).thread.anchor).toEqual({
        kind: 'pdf',
        assetId: fixture.assetId,
        annotationId: annotation.id,
        page: 1,
      });
    });
  });

  it('does not anchor a PDF thread to a soft-deleted annotation', async () => {
    await withFixture(async (fixture) => {
      const created = await createAnnotation(fixture);
      const annotation = (await created.json()) as Annotation;
      await request(
        'DELETE',
        annotationPath(fixture, annotation.id),
        'commenter',
        fixture.documentId,
      );
      const response = await request(
        'POST',
        `/api/documents/${fixture.documentId}/comments`,
        'commenter',
        fixture.documentId,
        {body: 'orphan', assetId: fixture.assetId, annotationId: annotation.id, page: 1},
      );
      expect(response.status).toBe(404);
    });
  });

  it('keeps existing text and image comment creation behavior unchanged', async () => {
    await withFixture(async (fixture) => {
      const text = await request(
        'POST',
        `/api/documents/${fixture.documentId}/comments`,
        'commenter',
        fixture.documentId,
        {body: 'text body', quote: 'text quote'},
      );
      expect(text.status).toBe(201);
      expect((await text.json()).thread.anchor).toEqual({kind: 'text'});

      const image = await request(
        'POST',
        `/api/documents/${fixture.documentId}/comments`,
        'commenter',
        fixture.documentId,
        {body: 'image body', assetId: fixture.assetId, x: 0.25, y: 0.75},
      );
      expect(image.status).toBe(201);
      expect((await image.json()).thread.anchor).toEqual({
        kind: 'image',
        assetId: fixture.assetId,
        x: 0.25,
        y: 0.75,
      });
    });
  });
});
