import {readFileSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {expect, test} from 'vitest';
import {
  PdfDocument,
  PdfiumArtifactError,
  facadeVersion,
  loadPdfium,
  open_document,
} from 'pdfium-wasm';

const fixture = readFileSync(new URL('../test-fixtures/one-page.pdf', import.meta.url));
const vendoredWasm = new URL('../vendor/pdfium/pdfium.wasm', import.meta.url);
const vendoredSha256 = 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

test('loads a PDF through the package root with injected engine bytes', async () => {
  const facade = await loadPdfium({wasmBinary: readFileSync(vendoredWasm)});
  expect(facade.open_document).toBe(open_document);
  expect(facade.facadeVersion()).toBe(facadeVersion());
  const doc = facade.open_document(fixture);
  try {
    expect(doc).toBeInstanceOf(PdfDocument);
    expect(doc.page_count()).toBe(1);
    expect(doc.page_info(0).width_pt).toBe(612);
  } finally {
    doc.free();
  }
});

test('loads a URL through the package root only after SHA-256 verification', async () => {
  const url = 'https://example.test/pdfium.wasm';
  let requestedUrl;
  const facade = await loadPdfium({
    url,
    expectedSha256: vendoredSha256,
    fetch: async (input) => {
      requestedUrl = input;
      return new Response(readFileSync(vendoredWasm));
    },
  });
  expect(requestedUrl).toBe(url);
  const doc = facade.open_document(fixture);
  try {
    expect(doc.page_count()).toBe(1);
  } finally {
    doc.free();
  }
});

test('reports missing vendored artifacts with a typed setup error', async () => {
  let violation;
  try {
    await loadPdfium({
      readFile: async (path) => {
        if (String(path).includes('vendor/pdfium/pdfium.wasm')) {
          const error = new Error('missing');
          error.code = 'ENOENT';
          throw error;
        }
        return readFile(path);
      },
    });
  } catch (error) {
    violation = error;
  }
  expect(violation).toBeInstanceOf(PdfiumArtifactError);
  expect(violation.code).toBe('PdfiumArtifactMissing');
  expect(violation.message).toContain('node scripts/pdfium/fetch-pdfium.mjs');
});
