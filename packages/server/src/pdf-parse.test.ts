import {Worker} from 'node:worker_threads';

import {PDFDocument} from 'pdf-lib';
import {afterEach, beforeEach, describe, expect, test, vi} from 'vitest';

import {
  MalformedPdfError,
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  PdfParseWorkerError,
  PdfTooManyPagesError,
} from './assets-types.js';
import {uploadAsset} from './assets.js';
import {
  parsePdfIsolated,
  PDF_PARSE_BUDGET_MS,
  processPdf,
  type PdfLimits,
} from './pdf-parse.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const limits: PdfLimits = {
  maxBytes: PDF_MAX_BYTES,
  maxPages: PDF_MAX_PAGES,
  parseBudgetMs: PDF_PARSE_BUDGET_MS,
};

const assetMocks = vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.ENCRYPTION_PROVIDER = 'local';
  process.env.ENCRYPTION_DEV_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.STORAGE_PROVIDER = 'local';
  return {records: new Map<string, Record<string, any>>()};
});

vi.mock('./assets-db.js', () => ({
  activateAsset: vi.fn(async (id: string) => {
    const record = assetMocks.records.get(id);
    if (record === undefined) throw new Error('Missing test asset');
    return record;
  }),
  assetSummaryWithVariants: vi.fn((asset, variants) => ({...asset, variants})),
  claimAsset: vi.fn(async (record: Record<string, any>) => {
    const stored = {...record, createdAt: '2026-01-01T00:00:00.000Z'};
    assetMocks.records.set(record.id, stored);
    return stored;
  }),
  getAsset: vi.fn(),
  getAssetVariant: vi.fn(),
  insertAssetVariant: vi.fn(),
  listAssetVariants: vi.fn(async () => []),
  releaseAssetClaim: vi.fn(async () => true),
  softDeleteAsset: vi.fn(),
}));

vi.mock('./storage.js', () => ({
  getStorageProvider: () => ({
    delete: vi.fn(async () => undefined),
    put: vi.fn(async () => undefined),
  }),
}));

async function makePdf(pages = 1): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < pages; index += 1) {
    pdf.addPage([612, 792]);
  }
  return Buffer.from(await pdf.save());
}

async function craftedSlowPdf(targetBytes: number): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (let index = 0; index < 12_000; index += 1) {
    pdf.addPage([612, 792]);
  }
  const document = Buffer.from(await pdf.save({useObjectStreams: false}));
  if (document.length >= targetBytes) return document;
  return Buffer.concat([
    document,
    Buffer.from('\n%'),
    Buffer.alloc(targetBytes - document.length - 9, 0x61),
    Buffer.from('\n%%EOF\n'),
  ]);
}

function comparablePdf(result: {
  pageCount: number;
  width: number;
  height: number;
  metadata: unknown;
}) {
  return {
    pageCount: result.pageCount,
    width: result.width,
    height: result.height,
    metadata: result.metadata,
  };
}

beforeEach(() => {
  assetMocks.records.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('parsePdfIsolated', () => {
  test('returns the same metadata as processPdf without detaching caller bytes', async () => {
    const pdf = await makePdf(2);
    const bytes = new Uint8Array(pdf);
    const expected = await processPdf(pdf, limits);

    const actual = await parsePdfIsolated(bytes, limits);

    expect(comparablePdf(actual)).toEqual(comparablePdf(expected));
    expect(actual.bytes).toEqual(pdf);
    expect(bytes.byteLength).toBe(pdf.length);
    // The same caller-owned view remains usable for another parse.
    expect((await processPdf(Buffer.from(bytes), limits)).pageCount).toBe(2);
  });

  test('maps malformed input to MalformedPdfError', async () => {
    const malformed = Buffer.from('%PDF-1.7\n%%EOF without objects\n');
    await expect(parsePdfIsolated(malformed, limits)).rejects.toBeInstanceOf(
      MalformedPdfError,
    );
  });

  test('maps more than 500 pages to PdfTooManyPagesError', async () => {
    const tooManyPages = await makePdf(PDF_MAX_PAGES + 1);
    await expect(parsePdfIsolated(tooManyPages, limits)).rejects.toBeInstanceOf(
      PdfTooManyPagesError,
    );
  });

  test(
    'keeps the event loop responsive and terminates a pathological parse',
    {timeout: 20_000},
    async () => {
      const slowPdf = await craftedSlowPdf(15 * 1024 * 1024);
      vi.resetModules();
      vi.stubEnv('PDF_PARSE_HARD_DEADLINE_MS', '250');
      vi.stubEnv('PDF_PARSE_WORKER_MEMORY_MB', '256');
      const [{parsePdfIsolated: parseWithShortDeadline}, errors] =
        await Promise.all([
          import('./pdf-parse.js'),
          import('./assets-types.js'),
        ]);
      const terminate = vi.spyOn(Worker.prototype, 'terminate');
      let ticks = 0;
      const timer = setInterval(() => {
        ticks += 1;
      }, 5);
      const startedAt = performance.now();
      try {
        await expect(
          parseWithShortDeadline(slowPdf, limits),
        ).rejects.toBeInstanceOf(errors.PdfParseTimeoutError);
      } finally {
        clearInterval(timer);
      }
      const elapsedMs = Math.round(performance.now() - startedAt);
      console.info(
        `PDF worker responsiveness: ${ticks} ticks in ${elapsedMs}ms`,
      );
      expect(ticks).toBeGreaterThan(10);
      expect(terminate).toHaveBeenCalled();
    },
  );

  test('rejects a worker crash as typed and uses a fresh worker next time', async () => {
    const pdf = await makePdf();
    const originalPostMessage = Worker.prototype.postMessage;
    const workers: Worker[] = [];
    let crashNextWorker = true;
    vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      ...args: Parameters<Worker['postMessage']>
    ) {
      workers.push(this);
      originalPostMessage.apply(this, args);
      if (crashNextWorker) {
        crashNextWorker = false;
        void this.terminate();
      }
    });

    await expect(parsePdfIsolated(pdf, limits)).rejects.toBeInstanceOf(
      PdfParseWorkerError,
    );
    await expect(parsePdfIsolated(pdf, limits)).resolves.toMatchObject({
      pageCount: 1,
    });
    expect(workers).toHaveLength(2);
    expect(workers[0]).not.toBe(workers[1]);
  });
});

describe('uploadAsset PDF parser seam', () => {
  test('uses an injected synchronous parser for fast deterministic tests', async () => {
    const pdf = await makePdf(2);
    const parsePdf = vi.fn(processPdf);

    const asset = await uploadAsset(DOCUMENT_ID, pdf, null, {parsePdf});

    expect(parsePdf).toHaveBeenCalledOnce();
    expect(parsePdf).toHaveBeenCalledWith(pdf);
    expect(asset.pageCount).toBe(2);
  });

  test('uses the real isolated worker by default', async () => {
    const pdf = await makePdf(3);
    const postMessage = vi.spyOn(Worker.prototype, 'postMessage');

    const asset = await uploadAsset(DOCUMENT_ID, pdf);

    expect(asset.pageCount).toBe(3);
    expect(postMessage).toHaveBeenCalledOnce();
  });
});
