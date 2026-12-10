import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';
import {afterAll, describe, expect, it, vi} from 'vitest';

import {
  createCommentThread,
  listCommentThreads,
} from './comments-db.js';
import {pool} from './db.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '33333333-3333-4333-8333-333333333333';
const author = {id: 'user_1', name: 'Ada Lovelace'};

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'thread-pdf',
    document_id: DOCUMENT_ID,
    quote: 'PDF quote',
    body: 'PDF comment',
    author_id: author.id,
    author_name: author.name,
    author_color: null,
    anchor_kind: 'pdf',
    asset_id: ASSET_ID,
    asset_x: null,
    asset_y: null,
    annotation_id: 'annotation-1',
    page: 3,
    resolved: false,
    block_id: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
    replies: [],
    ...overrides,
  };
}

async function mapRow(value: Record<string, unknown>) {
  const client = {
    query: vi.fn().mockResolvedValue({rows: [value]}),
  } as unknown as PoolClient;
  const threads = await listCommentThreads(DOCUMENT_ID, client);
  return threads[0]?.anchor;
}

afterAll(async () => {
  await pool.end();
});

describe('PDF comment anchor DB mapping', () => {
  it('maps a complete PDF row without dropping its annotation or page', async () => {
    await expect(mapRow(row())).resolves.toEqual({
      kind: 'pdf',
      assetId: ASSET_ID,
      annotationId: 'annotation-1',
      page: 3,
    });
  });

  it.each([
    ['missing asset', {asset_id: null}],
    ['missing annotation', {annotation_id: null}],
    ['missing page', {page: null}],
    ['negative page', {page: -1}],
    ['fractional page', {page: 1.5}],
    ['unknown kind', {anchor_kind: 'video'}],
  ])('falls back to text for a malformed legacy row with %s', async (_name, overrides) => {
    await expect(mapRow(row(overrides))).resolves.toEqual({kind: 'text'});
  });
});

async function createDocument(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'PDF comments')`,
    [id, `comments-pdf-test/${id}`],
  );
  return id;
}

async function withDocument(run: (documentId: string) => Promise<void>): Promise<void> {
  const documentId = await createDocument();
  try {
    await run(documentId);
  } finally {
    await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
  }
}

describe.skipIf(!TEST_DATABASE_URL)('PDF comment anchor persistence', () => {
  it('round-trips PDF, image, and legacy text anchors', async () => {
    await withDocument(async (documentId) => {
      const pdfId = randomUUID();
      const imageId = randomUUID();
      const textId = randomUUID();
      await createCommentThread(documentId, {
        id: pdfId,
        quote: 'PDF quote',
        body: 'PDF comment',
        author,
        assetId: ASSET_ID,
        annotationId: 'annotation-1',
        page: 3,
      });
      await createCommentThread(documentId, {
        id: imageId,
        quote: '',
        body: 'Image comment',
        author,
        assetId: ASSET_ID,
        x: 0.25,
        y: 0.75,
      });
      await createCommentThread(documentId, {
        id: textId,
        quote: 'Legacy quote',
        body: 'Legacy comment',
        author,
      });

      const threads = await listCommentThreads(documentId);
      const anchors = new Map(threads.map((thread) => [thread.id, thread.anchor]));
      expect(anchors.get(pdfId)).toEqual({
        kind: 'pdf',
        assetId: ASSET_ID,
        annotationId: 'annotation-1',
        page: 3,
      });
      expect(anchors.get(imageId)).toEqual({
        kind: 'image',
        assetId: ASSET_ID,
        x: 0.25,
        y: 0.75,
      });
      expect(anchors.get(textId)).toEqual({kind: 'text'});
    });
  });

  it.each([-1, 1.5, 2_147_483_648, 1e100])('rejects invalid PDF page %s without storing a thread', async (page) => {
    await withDocument(async (documentId) => {
      const id = randomUUID();
      await expect(createCommentThread(documentId, {
        id,
        quote: 'PDF quote',
        body: 'Invalid page',
        author,
        assetId: ASSET_ID,
        annotationId: 'annotation-1',
        page,
      })).rejects.toThrow('PDF anchor page must be a non-negative integer');
      await expect(listCommentThreads(documentId)).resolves.toEqual([]);
    });
  });

  it('rejects a PDF anchor without an annotation id', async () => {
    await withDocument(async (documentId) => {
      await expect(createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'PDF quote',
        body: 'Missing annotation',
        author,
        assetId: ASSET_ID,
        page: 3,
      })).rejects.toThrow('PDF anchor requires assetId and annotationId');
      await expect(listCommentThreads(documentId)).resolves.toEqual([]);
    });
  });

  it('rejects an unknown anchor kind at the persistence boundary', async () => {
    await withDocument(async (documentId) => {
      await expect(pool.query(
        `INSERT INTO comment_threads
           (id, document_id, quote, body, author_id, author_name, anchor_kind)
         VALUES ($1, $2, '', 'Unknown anchor', 'user_1', 'Ada Lovelace', 'video')`,
        [randomUUID(), documentId],
      )).rejects.toThrow('comment_threads_anchor_kind_check');
    });
  });
});
