import type {Server} from 'node:http';

import {PDFDocument, RotationTypes} from 'pdf-lib';
import sharp from 'sharp';
import {afterAll, beforeAll, beforeEach, describe, expect, test, vi} from 'vitest';

import {
  AssetTooLargeError,
  looksLikePdf,
  PDF_PARSE_BUDGET_MS,
  processPdf,
} from './assets.js';
import {
  MalformedPdfError,
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  PdfTooManyPagesError,
} from './assets-types.js';
import {mintTestToken} from './test-auth.test-helpers.js';

// Shared fake state. Setting the provider env here (before any module in this
// file loads `env.ts`) keeps the real crypto module on the deterministic
// local test key so upload/serve round-trips through real envelope encryption.
const mocks = vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.ENCRYPTION_PROVIDER = 'local';
  process.env.ENCRYPTION_DEV_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.STORAGE_PROVIDER = 'local';
  process.env.PDF_FEATURE_ENABLED = 'true';

  return {
    assets: new Map<string, Record<string, any>>(),
    objects: new Map<string, Buffer>(),
    released: [] as string[],
    variants: new Map<string, Record<string, any>>(),
  };
});

// In-memory stand-in for the asset tables. Mirrors assets-variants.test.ts's
// fake but keeps the new PDF columns (page_count / pdf_metadata) round-tripping
// so summaries carry the stored metadata, like the real assets-db selects.
vi.mock('./assets-db.js', () => {
  function fullVariant(asset: Record<string, any>) {
    return {
      byteSize: asset.byteSize,
      height: asset.height,
      mimeType: asset.mimeType,
      name: 'full',
      sha256: asset.sha256,
      width: asset.width,
    };
  }

  function variantSummary(row: Record<string, any>) {
    return {
      byteSize: row.byteSize,
      height: row.height,
      mimeType: row.mimeType,
      name: row.variant,
      sha256: row.sha256,
      width: row.width,
    };
  }

  function summary(record: Record<string, any>) {
    return {
      byteSize: record.byteSize,
      createdAt: record.createdAt,
      documentId: record.documentId,
      height: record.height,
      id: record.id,
      mimeType: record.mimeType,
      pageCount: record.pageCount ?? null,
      pdfMetadata: record.pdfMetadata ?? null,
      sha256: record.sha256,
      variants: [],
      width: record.width,
    };
  }

  function attach(
    asset: Record<string, any>,
    variants: Record<string, any>[],
  ) {
    return {
      ...asset,
      variants: [fullVariant(asset), ...variants.map(variantSummary)].sort(
        (left, right) =>
          ({full: 2, medium: 1, thumb: 0} as Record<string, number>)[
            left.name
          ] -
          ({full: 2, medium: 1, thumb: 0} as Record<string, number>)[
            right.name
          ],
      ),
    };
  }

  return {
    assetSummaryWithVariants: (
      asset: Record<string, any>,
      variants: Record<string, any>[],
    ) => attach(asset, variants),
    async claimAsset(record: Record<string, any>) {
      if (mocks.assets.has(record.id)) {
        return null;
      }
      // The real INSERT claims the id as soft-deleted (deleted_at = now()).
      const stored = {
        ...record,
        createdAt: '2026-01-01T00:00:00.000Z',
        deletedAt: true,
      };
      mocks.assets.set(record.id, stored);
      return {...summary(stored), ...stored};
    },
    async activateAsset(
      assetId: string,
      documentId: string,
      _wrappedDek: string,
      _nonce: Buffer,
    ) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt !== true
      ) {
        throw new Error('Asset claim is no longer active');
      }
      stored.deletedAt = false;
      return {...summary(stored), ...stored};
    },
    async releaseAssetClaim(
      assetId: string,
      documentId: string,
      _wrappedDek: string,
      _nonce: Buffer,
    ) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt !== true
      ) {
        return false;
      }
      mocks.assets.delete(assetId);
      mocks.released.push(assetId);
      return true;
    },
    async insertAssetVariant(
      record: Record<string, any>,
      claim: Record<string, any>,
    ) {
      const asset = mocks.assets.get(record.assetId);
      if (
        asset === undefined ||
        asset.documentId !== claim.documentId ||
        asset.deletedAt !== true ||
        asset.wrappedDek !== claim.wrappedDek
      ) {
        return null;
      }
      const stored = {
        ...record,
        createdAt: '2026-01-01T00:00:00.000Z',
        documentId: asset.documentId,
      };
      mocks.variants.set(`${record.assetId}:${record.variant}`, stored);
      return variantSummary(stored);
    },
    async getAsset(documentId: string, assetId: string) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt === true
      ) {
        return null;
      }
      return {...summary(stored), ...stored};
    },
    async getAssetVariant(
      documentId: string,
      assetId: string,
      variant: string,
    ) {
      const stored = mocks.variants.get(`${assetId}:${variant}`);
      if (
        stored === undefined ||
        mocks.assets.get(assetId)?.documentId !== documentId ||
        mocks.assets.get(assetId)?.deletedAt === true
      ) {
        return null;
      }
      return {...stored};
    },
    async listAssetVariants(documentId: string, assetId?: string) {
      return [...mocks.variants.values()].filter(
        (variant) =>
          variant.documentId === documentId &&
          (assetId === undefined || variant.assetId === assetId),
      );
    },
    async listAssets(documentId: string) {
      return [...mocks.assets.values()]
        .filter(
          (asset) =>
            asset.documentId === documentId && asset.deletedAt !== true,
        )
        .map((asset) =>
          attach(
            summary(asset),
            [...mocks.variants.values()].filter(
              (variant) => variant.assetId === asset.id,
            ),
          ),
        );
    },
    async softDeleteAsset(documentId: string, assetId: string) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt === true
      ) {
        return null;
      }
      const variants = [...mocks.variants.values()].filter(
        (variant) => variant.assetId === assetId,
      );
      for (const variant of variants) {
        mocks.variants.delete(`${assetId}:${variant.variant}`);
      }
      stored.deletedAt = true;
      stored.wrappedDek = null;
      return {
        storageKeys: [
          stored.storageKey,
          ...variants.map((variant) => variant.storageKey),
        ],
      };
    },
    async hardDeleteAsset(assetId: string) {
      mocks.assets.delete(assetId);
      for (const key of [...mocks.variants.keys()]) {
        if (key.startsWith(`${assetId}:`)) {
          mocks.variants.delete(key);
        }
      }
    },
  };
});

vi.mock('./storage.js', () => ({
  getStorageProvider: () => ({
    async put(key: string, body: Buffer): Promise<void> {
      mocks.objects.set(key, Buffer.from(body));
    },
    async get(key: string): Promise<Buffer> {
      const body = mocks.objects.get(key);
      if (body === undefined) {
        throw new Error(`Missing object ${key}`);
      }
      return Buffer.from(body);
    },
    async delete(key: string): Promise<void> {
      mocks.objects.delete(key);
    },
  }),
}));

vi.mock('./db.js', () => ({
  createDocumentFromTemplate: vi.fn(),
  createDocumentRecord: vi.fn(),
  deleteDocumentRecord: vi.fn(async () => true),
  documentExists: vi.fn(async () => true),
  getDocument: vi.fn(async (id: string) => ({
    createdAt: '2026-01-01T00:00:00.000Z',
    id,
    title: 'Test document',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })),
  getDocumentLocation: vi.fn(async (id: string) =>
    id === '11111111-1111-4111-8111-111111111111'
      ? {bucket: 'acme', id, key: 'contracts/msa'}
      : {bucket: 'other', id, key: 'secret/other'},
  ),
  getDocumentState: vi.fn(async () => null),
  listDocuments: vi.fn(async () => []),
  pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
  renameDocument: vi.fn(),
  updateDocumentState: vi.fn(),
}));

vi.mock('./buckets-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./buckets-db.js')>();
  return {
    ...actual,
    getBucket: vi.fn(async (name: string) => ({
      createdAt: '2026-01-01T00:00:00.000Z',
      name,
    })),
    listBucketDocuments: vi.fn(async (_scope, bucket: string) => ({
      bucket,
      commonPrefixes: [],
      delimiter: '',
      documents: [],
      isTruncated: false,
      maxKeys: 1000,
      prefix: '',
      sort: 'updated',
    })),
  };
});

vi.mock('./comments-db.js', () => ({
  addCommentReply: vi.fn(),
  createCommentThread: vi.fn(),
  deleteCommentThread: vi.fn(async () => true),
  listCommentThreads: vi.fn(async () => []),
  listCommentThreadPage: vi.fn(
    async (): Promise<{items: unknown[]; nextCursor: number | null}> => ({
      items: [],
      nextCursor: null,
    }),
  ),
  listCommentReplyPage: vi.fn(
    async () => ({items: [], nextCursor: null}),
  ),
  setCommentResolved: vi.fn(),
}));

vi.mock('./history-db.js', () => ({
  getVersion: vi.fn(async () => null),
  listVersions: vi.fn(async () => []),
}));

vi.mock('./markdown.js', () => ({
  deleteBlock: vi.fn(),
  exportDocumentMarkdown: vi.fn(async () => ''),
  importDocumentMarkdown: vi.fn(async () => undefined),
  insertBlocks: vi.fn(async () => ({blockIds: [], inserted: 0})),
  listBlocks: vi.fn(
    async (): Promise<
      Array<{id: string; index: number; text: string; type: string}>
    > => [],
  ),
  markdownFromYState: vi.fn(() => ''),
  readBlockMarkdown: vi.fn(async () => ''),
  replaceBlockMarkdown: vi.fn(),
  restoreDocumentFromJSON: vi.fn(async () => new Uint8Array()),
}));

vi.mock('./seed.js', () => ({
  createInitialState: vi.fn(() => new Uint8Array()),
  readStateAsJSON: vi.fn(() => ({root: {}})),
}));

vi.mock('./translation-db.js', () => ({
  deleteTranslation: vi.fn(),
  getTranslation: vi.fn(async () => null),
  listTranslations: vi.fn(async () => []),
}));

vi.mock('./translation.js', () => ({
  translateDocument: vi.fn(),
}));

const DOC = '11111111-1111-4111-8111-111111111111';

type AssetJson = {
  byteSize: number;
  createdAt: string;
  documentId: string;
  height: number;
  id: string;
  mimeType: string;
  pageCount: number | null;
  pdfMetadata: Record<string, unknown> | null;
  sha256: string;
  variants: Array<{name: string} & Record<string, unknown>>;
  width: number;
};

type AssetResponse = {
  bytes: Buffer;
  headers: Record<string, string>;
  status: number;
};

let api: typeof import('./api.js');
let httpServer: Server;
let baseUrl: string;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  delete process.env.AUTH_DISABLE_COLLECTION_ROUTES;

  vi.resetModules();
  api = await import('./api.js');

  const app = api.createApi({} as never, {} as never);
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
  await new Promise<void>((resolve, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  mocks.assets.clear();
  mocks.objects.clear();
  mocks.released.length = 0;
  mocks.variants.clear();
});

async function token(
  role: 'viewer' | 'editor' | 'owner',
  documentId = DOC,
): Promise<string> {
  return mintTestToken({
    actor: {color: '#2563eb', id: 'user_123', name: 'Ada Lovelace'},
    bucket: 'acme',
    documentId,
    prefix: 'contracts/',
    role,
  });
}

async function makePdf(options: {pages?: number} = {}): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const pages = options.pages ?? 1;
  for (let page = 0; page < pages; page += 1) {
    pdf.addPage([612, 792]);
  }
  return Buffer.from(await pdf.save());
}

async function postAsset(
  documentId: string,
  body: Buffer,
  contentType: string,
): Promise<{status: number; body: Record<string, any> | null}> {
  const response = await fetch(
    `${baseUrl}/api/documents/${documentId}/assets`,
    {
      // Copy into a plain ArrayBuffer-backed view: the DOM BodyInit types do
      // not accept Node's Buffer<ArrayBufferLike>.
      body: new Uint8Array(body),
      headers: {
        authorization: `Bearer ${await token('editor', documentId)}`,
        'content-type': contentType,
      },
      method: 'POST',
    },
  );
  return {
    status: response.status,
    body: await response.json().catch(() => null),
  };
}

async function upload(
  documentId: string,
  body: Buffer,
  contentType: string,
): Promise<AssetJson> {
  const {status, body: payload} = await postAsset(
    documentId,
    body,
    contentType,
  );
  if (status !== 201 || payload?.asset === undefined) {
    throw new Error(
      `asset upload failed: ${status} ${JSON.stringify(payload)}`,
    );
  }
  return payload.asset as AssetJson;
}

async function getAsset(
  documentId: string,
  assetId: string,
): Promise<AssetResponse> {
  const response = await fetch(
    `${baseUrl}/api/documents/${documentId}/assets/${assetId}`,
    {headers: {authorization: `Bearer ${await token('viewer', documentId)}`}},
  );
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    headers,
    status: response.status,
  };
}

describe('PDF assets', () => {
  test('stores a PDF with page metadata and serves it as an attachment', async () => {
    const pdf = await makePdf({pages: 3});
    const created = await upload(DOC, pdf, 'application/pdf');
    expect(created.mimeType).toBe('application/pdf');
    expect(created.pageCount).toBe(3);
    const res = await getAsset(DOC, created.id);
    expect(res.headers['content-disposition']).toBe('attachment');
    expect(res.headers['cache-control']).toBe('no-store');
    // Page-1 geometry and the full-only rendition set.
    expect(created.width).toBe(612);
    expect(created.height).toBe(792);
    expect(created.pdfMetadata).toMatchObject({
      cropBox: {height: 792, width: 612, x: 0, y: 0},
      mediaBox: {height: 792, width: 612, x: 0, y: 0},
      rotation: 0,
      userUnit: 1,
    });
    expect(created.variants.map((variant) => variant.name)).toEqual(['full']);
    // Exactly one ciphertext object: no thumb/medium variants for a PDF.
    expect(mocks.objects.size).toBe(1);
    expect([...mocks.objects.keys()][0]).toMatch(/\/full$/);
    const stored = mocks.assets.get(created.id);
    expect(stored?.pageCount).toBe(3);
    expect(stored?.pdfMetadata).toMatchObject({rotation: 0, userUnit: 1});
    // Served bytes are the original upload, under PDF-safe headers.
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['etag']).toBe(`"${created.sha256}"`);
    expect(res.bytes).toEqual(pdf);
  });

  test('trusts the sniffed bytes, not the declared Content-Type', async () => {
    const pdf = await makePdf({pages: 1});
    const sniffedWrongType = await upload(
      DOC,
      pdf,
      'application/octet-stream',
    );
    expect(sniffedWrongType.mimeType).toBe('application/pdf');
    expect(sniffedWrongType.pageCount).toBe(1);

    const lyingType = await upload(DOC, await makePdf(), 'image/png');
    expect(lyingType.mimeType).toBe('application/pdf');
  });

  test('keeps images on the old path with variants and image headers', async () => {
    const image = await sharp({
      create: {
        width: 1280,
        height: 640,
        channels: 3,
        background: {b: 30, g: 80, r: 200},
      },
    })
      .png()
      .toBuffer();

    const created = await upload(DOC, image, 'image/png');
    expect(created.mimeType).toBe('image/png');
    expect(created.pageCount).toBeNull();
    expect(created.pdfMetadata).toBeNull();
    expect(created.variants.map((variant) => variant.name)).toEqual([
      'thumb',
      'medium',
      'full',
    ]);
    // The old path stores one ciphertext object per rendition.
    expect(mocks.objects.size).toBe(3);

    const res = await getAsset(DOC, created.id);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(
      'private, max-age=3600, immutable',
    );
    expect(res.headers['content-disposition']).toBeUndefined();
    expect(res.bytes).toEqual(image);
  });

  test('rejects a malformed PDF with 415 and never stores it', async () => {
    const garbage = Buffer.from(
      '%PDF-1.7\nthis is not a structurally valid pdf at all\n',
    );
    const response = await postAsset(DOC, garbage, 'application/pdf');
    expect(response.status).toBe(415);
    expect(response.body).toEqual({
      error: 'Unsupported or malformed PDF',
    });
    expect(mocks.assets.size).toBe(0);
    expect(mocks.objects.size).toBe(0);
  });

  test('rejects a PDF over the page limit with 422', async () => {
    const tooManyPages = await makePdf({pages: PDF_MAX_PAGES + 1});
    const response = await postAsset(DOC, tooManyPages, 'application/pdf');
    expect(response.status).toBe(422);
    expect(response.body).toEqual({error: 'PDF exceeds the page limit'});
    expect(mocks.assets.size).toBe(0);
  });

  test('accepts a PDF exactly at the page limit', async () => {
    const atLimit = await makePdf({pages: PDF_MAX_PAGES});
    const created = await upload(DOC, atLimit, 'application/pdf');
    expect(created.pageCount).toBe(PDF_MAX_PAGES);
  });

  test('rejects a PDF over 15 MiB with 413', async () => {
    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.alloc(PDF_MAX_BYTES, 0x61),
    ]);
    const response = await postAsset(DOC, oversized, 'application/pdf');
    expect(response.status).toBe(413);
    expect(mocks.assets.size).toBe(0);
  });
});

describe('processPdf limits', () => {
  test('reports the documented defaults', () => {
    expect(PDF_MAX_BYTES).toBe(15 * 1024 * 1024);
    expect(PDF_MAX_PAGES).toBe(500);
    expect(PDF_PARSE_BUDGET_MS).toBeGreaterThan(0);
  });

  test('sniffs the PDF magic header at offset 0', () => {
    expect(looksLikePdf(Buffer.from('%PDF-1.7\nrest'))).toBe(true);
    expect(looksLikePdf(Buffer.from('junk before %PDF-1.7'))).toBe(false);
    expect(looksLikePdf(Buffer.from(''))).toBe(false);
  });

  test('throws a typed error for malformed PDF bytes', async () => {
    const malformed = Buffer.from(
      '%PDF-1.7\n%%EOF without any xref or objects\n',
    );
    await expect(processPdf(malformed)).rejects.toBeInstanceOf(
      MalformedPdfError,
    );
  });

  test('throws a typed error when the magic header is missing', async () => {
    await expect(processPdf(Buffer.from('GIF89a pdf bytes'))).rejects.toBeInstanceOf(
      MalformedPdfError,
    );
  });

  test('throws a typed error for an empty or missing body', async () => {
    await expect(processPdf(Buffer.alloc(0))).rejects.toBeInstanceOf(
      MalformedPdfError,
    );
    await expect(
      processPdf(undefined as unknown as Buffer),
    ).rejects.toBeInstanceOf(MalformedPdfError);
  });

  test('throws AssetTooLargeError beyond the byte cap before parsing', async () => {
    const oversized = Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.alloc(16, 0x61),
    ]);
    await expect(
      processPdf(oversized, {maxBytes: 15}),
    ).rejects.toBeInstanceOf(AssetTooLargeError);
  });

  test('throws PdfTooManyPagesError beyond the page cap', async () => {
    const pdf = await makePdf({pages: 3});
    await expect(processPdf(pdf, {maxPages: 2})).rejects.toBeInstanceOf(
      PdfTooManyPagesError,
    );
    const at = await processPdf(pdf, {maxPages: 3});
    expect(at.pageCount).toBe(3);
  });

  test('enforces the parsing time budget after load', async () => {
    const pdf = await makePdf({pages: 2});
    await expect(
      processPdf(pdf, {parseBudgetMs: 0}),
    ).rejects.toBeInstanceOf(MalformedPdfError);
  });

  test('uses the CropBox and swaps dimensions for a 90 degree rotation', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    page.setCropBox(0, 0, 300, 400);
    const portrait = await processPdf(Buffer.from(await pdf.save()));
    expect(portrait.width).toBe(300);
    expect(portrait.height).toBe(400);
    expect(portrait.metadata.cropBox).toEqual({
      height: 400,
      width: 300,
      x: 0,
      y: 0,
    });

    const rotated = await PDFDocument.create();
    const rotatedPage = rotated.addPage([612, 792]);
    rotatedPage.setRotation({type: RotationTypes.Degrees, angle: 90});
    const landscape = await processPdf(Buffer.from(await rotated.save()));
    expect(landscape.width).toBe(792);
    expect(landscape.height).toBe(612);
    expect(landscape.metadata.rotation).toBe(90);
  });

  test('rounds positive fractional dimensions to at least one', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([100, 100]);
    page.setCropBox(0, 0, 0.4, 0.49);
    const processed = await processPdf(Buffer.from(await pdf.save()));
    expect(processed.width).toBe(1);
    expect(processed.height).toBe(1);
    expect(processed.metadata.cropBox).toEqual({
      x: 0,
      y: 0,
      width: 0.4,
      height: 0.49,
    });
  });

  test('falls back to 612x792 when the page-1 boxes are degenerate', async () => {
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([612, 792]);
    page.setMediaBox(0, 0, -20, -10);
    page.setCropBox(0, 0, -20, -10);
    const processed = await processPdf(Buffer.from(await pdf.save()));
    expect(processed.width).toBe(612);
    expect(processed.height).toBe(792);
    expect(processed.metadata.mediaBox).toBeNull();
    expect(processed.metadata.cropBox).toBeNull();
    expect(processed.metadata.userUnit).toBe(1);
  });
});
