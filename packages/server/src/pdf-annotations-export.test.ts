import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';

import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {PDFDocument} from 'pdf-lib';

import {processPdf, storeProcessedAsset} from './assets.js';
import type {Actor} from './auth-types.js';
import {createBucket} from './buckets-db.js';
import {createCommentThread, listCommentThreads} from './comments-db.js';
import {createDocumentRecord, pool} from './db.js';
import {
  createPdfAnnotation,
  deletePdfAnnotation,
  listPdfAnnotations,
} from './pdf-annotations-db.js';
import {
  remapAnnotations,
  validateAnnotationsFile,
} from './flowdoc/annotations.js';
import {exportFlowdoc} from './flowdoc/export-service.js';
import {importFlowdoc} from './flowdoc/import-service.js';
import {readFlowdocLimits} from './flowdoc/limits.js';
import {
  editManifest,
  replaceZipEntryAndRechecksum,
} from './flowdoc/parse.test-helpers.js';
import {readFlowdocZip} from './flowdoc/zip.js';
import {makeBuildDocument} from './flowdoc/build.test-helpers.js';
import {createYStateFromJSON} from './seed.js';

const limits = readFlowdocLimits(process.env);
const actor: Actor = {id: 'pdf-export-actor', name: 'PDF Export Author'};

type Fixture = {
  bucket: string;
  documentId: string;
  assetId: string;
  pdfBytes: Buffer;
};

async function makeFixture(): Promise<Fixture> {
  const bucket = `pdf-export-${randomUUID()}`;
  const documentId = randomUUID();
  const assetId = randomUUID();
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 300]);
  pdf.addPage([200, 300]);
  const pdfBytes = Buffer.from(await pdf.save());

  await createBucket(bucket, undefined, actor);
  await createDocumentRecord(
    documentId,
    bucket,
    'source/document',
    'PDF annotation export',
    createYStateFromJSON(makeBuildDocument({markIds: []})),
  );
  await storeProcessedAsset(documentId, await processPdf(pdfBytes), {
    assetId,
    createdBy: actor.id,
  });
  return {bucket, documentId, assetId, pdfBytes};
}

async function createTwoAnnotations(fixture: Fixture) {
  const first = await createPdfAnnotation(
    fixture.documentId,
    fixture.assetId,
    actor.id,
    {
      page: 0,
      kind: 'highlight',
      geometry: {quads: [{x: 10, y: 20, w: 80, h: 12}]},
      quote: 'first selected text',
      style: {color: '#ffff00', opacity: 0.4},
    },
  );
  const second = await createPdfAnnotation(
    fixture.documentId,
    fixture.assetId,
    'second-author',
    {
      page: 1,
      kind: 'ink',
      geometry: {points: [{x: 12.5, y: 44.25}, {x: 20, y: 50}]},
      quote: 'second selected text',
      style: {color: '#ff0000', width: 2},
    },
  );
  await createCommentThread(fixture.documentId, {
    id: `pdf-thread-${randomUUID()}`,
    quote: '',
    body: 'Discuss this highlight',
    author: actor,
    assetId: fixture.assetId,
    annotationId: first.id,
    page: first.page,
  });
  const deleted = await createPdfAnnotation(
    fixture.documentId,
    fixture.assetId,
    actor.id,
    {
      page: 0,
      kind: 'pin',
      geometry: {rect: {x: 1, y: 2, w: 3, h: 4}},
      quote: 'deleted',
      style: {},
    },
  );
  expect(
    await deletePdfAnnotation(fixture.documentId, fixture.assetId, deleted.id),
  ).toBe(true);
  return {first, second, deleted};
}

async function exportFixture(
  fixture: Fixture,
  profile: 'archive' | 'content' = 'archive',
  overrides: Partial<typeof limits> = {},
) {
  return exportFlowdoc(
    {flush: async () => undefined},
    fixture.documentId,
    {profile, includeHistory: false, limits: {...limits, ...overrides}},
    actor,
  );
}

async function annotationsEntry(bytes: Buffer) {
  const files = await readFlowdocZip(bytes, limits);
  const entry = files.get('annotations.json');
  expect(entry, 'annotations.json must be present').toBeDefined();
  return JSON.parse(entry!.toString('utf8')) as {
    version: number;
    annotations: Array<Record<string, unknown>>;
  };
}

async function importArchive(
  fixture: Fixture,
  bytes: Buffer,
  suffix = randomUUID(),
) {
  return importFlowdoc(
    bytes,
    {
      bucket: fixture.bucket,
      key: `imports/${suffix}`,
      mode: 'new',
      includeHistory: false,
      limits,
    },
    actor,
  );
}

describe.skipIf(!TEST_DATABASE_URL)('PDF annotation document archives', () => {
  beforeAll(async () => {
    const table = await pool.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_name = 'pdf_annotations'`,
    );
    expect(table.rows, 'migration 0013 must be applied').toHaveLength(1);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('round-trips live annotations and remaps assets, annotation ids, and PDF comment anchors', async () => {
    const fixture = await makeFixture();
    try {
      const {first, second, deleted} = await createTwoAnnotations(fixture);
      const exported = await exportFixture(fixture);
      const file = await annotationsEntry(exported.bytes);

      expect(file.version).toBe(1);
      expect(file.annotations).toHaveLength(2);
      expect(file.annotations).toEqual([
        {
          id: first.id,
          assetId: fixture.assetId,
          page: 0,
          kind: 'highlight',
          geometry: {quads: [{x: 10, y: 20, w: 80, h: 12}]},
          quote: 'first selected text',
          style: {color: '#ffff00', opacity: 0.4},
          authorId: actor.id,
          createdAt: first.createdAt,
          updatedAt: first.updatedAt,
        },
        {
          id: second.id,
          assetId: fixture.assetId,
          page: 1,
          kind: 'ink',
          geometry: {points: [{x: 12.5, y: 44.25}, {x: 20, y: 50}]},
          quote: 'second selected text',
          style: {color: '#ff0000', width: 2},
          authorId: 'second-author',
          createdAt: second.createdAt,
          updatedAt: second.updatedAt,
        },
      ]);
      expect(file.annotations.map((annotation) => annotation.id)).not.toContain(deleted.id);
      expect(exported.manifest.annotations).toEqual({
        included: true,
        file: 'annotations.json',
        count: 2,
      });
      expect(exported.manifest.features.pdfAnnotations).toBe(true);
      expect(exported.manifest.requiredFeatures).toContain('pdfAnnotations');

      const imported = await importArchive(fixture, exported.bytes);
      const assets = await pool.query<{id: string}>(
        'SELECT id FROM document_assets WHERE document_id = $1',
        [imported.document.id],
      );
      expect(assets.rows).toHaveLength(1);
      const importedAssetId = assets.rows[0]!.id;
      expect(importedAssetId).not.toBe(fixture.assetId);
      const annotations = await listPdfAnnotations(imported.document.id, importedAssetId);
      expect(annotations).toHaveLength(2);
      expect(annotations.map((annotation) => annotation.id)).not.toEqual(
        expect.arrayContaining([first.id, second.id]),
      );
      // Import remaps annotation ids. `listPdfAnnotations` orders by
      // (created_at, id), and these fixtures share a millisecond timestamp, so
      // the UUID tiebreak is intentionally not insertion order. Compare the
      // round-tripped content in page order instead of guessing the UUID order.
      expect(
        annotations
          .map((annotation) => ({
            page: annotation.page,
            kind: annotation.kind,
            geometry: annotation.geometry,
            quote: annotation.quote,
            style: annotation.style,
            authorId: annotation.authorId,
            createdAt: annotation.createdAt,
            updatedAt: annotation.updatedAt,
          }))
          .sort((left, right) => left.page - right.page),
      ).toEqual([
        {
          page: 0,
          kind: 'highlight',
          geometry: {quads: [{x: 10, y: 20, w: 80, h: 12}]},
          quote: 'first selected text',
          style: {color: '#ffff00', opacity: 0.4},
          authorId: actor.id,
          createdAt: first.createdAt,
          updatedAt: first.updatedAt,
        },
        {
          page: 1,
          kind: 'ink',
          geometry: {points: [{x: 12.5, y: 44.25}, {x: 20, y: 50}]},
          quote: 'second selected text',
          style: {color: '#ff0000', width: 2},
          authorId: 'second-author',
          createdAt: second.createdAt,
          updatedAt: second.updatedAt,
        },
      ]);

      const importedHighlight = annotations.find(
        (annotation) => annotation.quote === 'first selected text',
      )!;
      const threads = await listCommentThreads(imported.document.id);
      expect(threads).toHaveLength(1);
      expect(threads[0]!.anchor).toEqual({
        kind: 'pdf',
        assetId: importedAssetId,
        annotationId: importedHighlight.id,
        page: 0,
      });
    } finally {
      await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM flowdoc_imports WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
      await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
    }
  });

  it('round-trips CRLF, LF, and tab in annotation quotes', async () => {
    const fixture = await makeFixture();
    try {
      const quote = 'first line\r\nsecond line\nthird\tcolumn';
      const source = await createPdfAnnotation(
        fixture.documentId,
        fixture.assetId,
        actor.id,
        {
          page: 0,
          kind: 'highlight',
          geometry: {quads: [{x: 10, y: 20, w: 80, h: 12}]},
          quote,
          style: {color: '#ffff00'},
        },
      );
      const exported = await exportFixture(fixture);
      const file = await annotationsEntry(exported.bytes);
      expect(file.annotations).toHaveLength(1);
      expect(file.annotations[0]!.quote).toBe(quote);

      const imported = await importArchive(fixture, exported.bytes);
      const assets = await pool.query<{id: string}>(
        'SELECT id FROM document_assets WHERE document_id = $1',
        [imported.document.id],
      );
      const annotations = await listPdfAnnotations(
        imported.document.id,
        assets.rows[0]!.id,
      );
      expect(annotations).toHaveLength(1);
      expect(annotations[0]!.quote).toBe(quote);
      expect(annotations[0]!.id).not.toBe(source.id);
    } finally {
      await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM flowdoc_imports WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
      await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
    }
  });

  it('rejects a manifest annotation count that differs from annotations.json without a partial write', async () => {
    const fixture = await makeFixture();
    try {
      await createTwoAnnotations(fixture);
      const exported = await exportFixture(fixture);
      const tampered = await editManifest(exported.bytes, (manifest) => {
        manifest.annotations = {included: true, file: 'annotations.json', count: 1};
      });
      const before = await pool.query(
        'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
        [fixture.bucket],
      );
      await expect(importArchive(fixture, tampered)).rejects.toMatchObject({
        status: 422,
        code: 'InvalidManifest',
      });
      const after = await pool.query(
        'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
        [fixture.bucket],
      );
      expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
    } finally {
      await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM flowdoc_imports WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
      await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
    }
  });

  it.each(['count', 'byte'] as const)(
    'truncates annotations at the %s budget with a warning and no dangling PDF anchors',
    async (budget) => {
      const fixture = await makeFixture();
      try {
        const {first, second} = await createTwoAnnotations(fixture);
        await createCommentThread(fixture.documentId, {
          id: `pdf-thread-${randomUUID()}`,
          quote: '',
          body: 'Discuss this ink mark',
          author: actor,
          assetId: fixture.assetId,
          annotationId: second.id,
          page: second.page,
        });
        if (budget === 'count') {
          // maxCommentThreads also bounds comments, so keep only the thread
          // whose annotation will be dropped by the count truncation.
          await pool.query(
            'DELETE FROM comment_threads WHERE document_id = $1 AND annotation_id = $2',
            [fixture.documentId, first.id],
          );
        }
        const baseline = await exportFixture(fixture);
        const baselineFile = await annotationsEntry(baseline.bytes);
        const oneAnnotationBytes = Buffer.byteLength(
          `${JSON.stringify({
            version: 1,
            annotations: [baselineFile.annotations[0]],
          }, null, 2)}\n`,
        );
        const exported = await exportFixture(
          fixture,
          'archive',
          budget === 'count'
            ? {maxCommentThreads: 1}
            : {maxCommentsBytes: oneAnnotationBytes},
        );
        const file = await annotationsEntry(exported.bytes);
        expect(file.annotations.map((annotation) => annotation.id)).toEqual([first.id]);
        expect(exported.manifest.warnings).toContain(
          'annotations truncated to fit export limits',
        );

        const files = await readFlowdocZip(exported.bytes, limits);
        const comments = JSON.parse(files.get('comments.json')!.toString('utf8')) as {
          threads: Array<{
            body: string;
            anchor: {kind: string; annotationId?: string};
          }>;
        };
        expect(comments.threads).toHaveLength(budget === 'count' ? 1 : 2);
        if (budget === 'byte') {
          expect(comments.threads.find((thread) => thread.body === 'Discuss this highlight')?.anchor)
            .toMatchObject({kind: 'pdf', annotationId: first.id});
        }
        expect(comments.threads.find((thread) => thread.body === 'Discuss this ink mark')?.anchor)
          .toEqual({kind: 'text'});
        const liveIds = new Set(file.annotations.map((annotation) => annotation.id));
        for (const thread of comments.threads) {
          if (thread.anchor.kind === 'pdf') {
            expect(liveIds.has(thread.anchor.annotationId!)).toBe(true);
          }
        }
      } finally {
        await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
        await pool.query('DELETE FROM flowdoc_imports WHERE actor_id = $1', [actor.id]);
        await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
        await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
      }
    },
  );

  it('omits annotations from the content profile with a warning', async () => {
    const fixture = await makeFixture();
    try {
      await createTwoAnnotations(fixture);
      const exported = await exportFixture(fixture, 'content');
      const files = await readFlowdocZip(exported.bytes, limits);
      expect(files.has('annotations.json')).toBe(false);
      expect(files.has('comments.json')).toBe(false);
      expect(exported.manifest.annotations).toEqual({
        included: false,
        file: null,
        count: 0,
      });
      expect(exported.manifest.features.pdfAnnotations).toBe(false);
      expect(exported.manifest.requiredFeatures).not.toContain('pdfAnnotations');
      expect(exported.manifest.warnings).toContain(
        'annotations omitted for the content profile',
      );
    } finally {
      await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
      await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
    }
  });

  it('keeps archive export fail-closed for a legacy unexportable row', async () => {
    const fixture = await makeFixture();
    try {
      await pool.query(
        `INSERT INTO pdf_annotations
           (id, document_id, asset_id, page, kind, geometry, quote, style, author_id)
         VALUES ($1, $2, $3, 0, 'highlight', '{}'::jsonb, $4, '{}'::jsonb, $5)`,
        [
          randomUUID(),
          fixture.documentId,
          fixture.assetId,
          'legacy\u0001quote',
          actor.id,
        ],
      );
      await expect(exportFixture(fixture)).rejects.toMatchObject({
        status: 422,
        code: 'InvalidAnnotations',
      });
    } finally {
      await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
      await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
    }
  });

  it.each([
    'an asset from another document',
    'a duplicate annotation id',
    'a page beyond the PDF page count',
    'a PDF comment anchor with an unknown annotation',
  ])('rejects %s with a typed error and no partial document write', async (caseName) => {
    const fixture = await makeFixture();
    try {
      const {first} = await createTwoAnnotations(fixture);
      const exported = await exportFixture(fixture);
      const files = await readFlowdocZip(exported.bytes, limits);
      const annotationFile = JSON.parse(
        files.get('annotations.json')!.toString('utf8'),
      ) as {version: 1; annotations: Array<Record<string, unknown>>};

      if (caseName === 'an asset from another document') {
        const otherDocumentId = randomUUID();
        const otherAssetId = randomUUID();
        await createDocumentRecord(
          otherDocumentId,
          fixture.bucket,
          `other/${otherDocumentId}`,
          'Other document',
          createYStateFromJSON(makeBuildDocument({markIds: []})),
        );
        await storeProcessedAsset(
          otherDocumentId,
          await processPdf(fixture.pdfBytes),
          {assetId: otherAssetId, createdBy: actor.id},
        );
        annotationFile.annotations[0]!.assetId = otherAssetId;
      } else if (caseName === 'a duplicate annotation id') {
        annotationFile.annotations[1]!.id = first.id;
      } else if (caseName === 'a page beyond the PDF page count') {
        annotationFile.annotations[0]!.page = 2;
      } else {
        const commentFile = JSON.parse(
          files.get('comments.json')!.toString('utf8'),
        ) as {threads: Array<{anchor: Record<string, unknown>}>};
        commentFile.threads[0]!.anchor.annotationId = randomUUID();
        const commentsBytes = Buffer.from(`${JSON.stringify(commentFile, null, 2)}\n`);
        const withBadComment = await replaceZipEntryAndRechecksum(
          exported.bytes,
          'comments.json',
          commentsBytes,
        );
        const before = await pool.query(
          'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
          [fixture.bucket],
        );
        await expect(importArchive(fixture, withBadComment)).rejects.toMatchObject({
          status: 422,
          code: 'InvalidComments',
        });
        const after = await pool.query(
          'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
          [fixture.bucket],
        );
        expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
        return;
      }

      const annotationsBytes = Buffer.from(`${JSON.stringify(annotationFile, null, 2)}\n`);
      const tampered = await replaceZipEntryAndRechecksum(
        exported.bytes,
        'annotations.json',
        annotationsBytes,
      );
      const before = await pool.query(
        'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
        [fixture.bucket],
      );
      await expect(importArchive(fixture, tampered)).rejects.toMatchObject({
        status: 422,
        code: 'InvalidAnnotations',
      });
      const after = await pool.query(
        'SELECT count(*)::int AS count FROM documents WHERE bucket = $1',
        [fixture.bucket],
      );
      expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
    } finally {
      await pool.query('DELETE FROM flowdoc_transfers WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM flowdoc_imports WHERE actor_id = $1', [actor.id]);
      await pool.query('DELETE FROM documents WHERE bucket = $1', [fixture.bucket]);
      await pool.query('DELETE FROM buckets WHERE name = $1', [fixture.bucket]);
    }
  });
});

it('accepts the existing comment-style annotation id format and remaps it to a fresh id', () => {
  const assetId = '11111111-1111-4111-8111-111111111111';
  const file = validateAnnotationsFile(
    {
      version: 1,
      annotations: [{
        id: 'highlight-1',
        assetId,
        page: 0,
        kind: 'highlight',
        geometry: {quads: [{x: 1, y: 2, w: 3, h: 4}]},
        quote: 'text',
        style: {},
        authorId: 'author-1',
        createdAt: '2026-12-09T00:00:00.000Z',
        updatedAt: '2026-12-09T00:00:00.000Z',
      }],
    },
    {
      assets: new Map([[assetId, {mimeType: 'application/pdf', pageCount: 1}]]),
      limits,
    },
  );
  const freshId = randomUUID();
  const remappedAssetId = '22222222-2222-4222-8222-222222222222';
  const remapped = remapAnnotations(file, {
    annotationIds: new Map([['highlight-1', freshId]]),
    assetIds: new Map([[assetId, remappedAssetId]]),
  });
  expect(remapped.annotations[0]).toMatchObject({
    id: freshId,
    assetId: remappedAssetId,
    quote: 'text',
  });
});
