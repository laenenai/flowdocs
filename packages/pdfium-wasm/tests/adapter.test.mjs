// The engine adapter must not depend on Node built-ins. These tests inject a
// browser fetch returning a Blob and a module loader, without importing fs.
import {test, expect} from 'vitest';
import {loadPdfium} from '../js/pdfium-glue.mjs';

const WASM_BYTES = new TextEncoder().encode('browser wasm');
const WASM_SHA256 = '9f55795166073226c48a9a77f4e79802269b58b2ae04a6ada34364236848832f';
const URL = 'https://example.test/pdfium.wasm';

function fakeVendor({onInit, malloc = () => 16} = {}) {
  return {
    PDFiumLibrary: {
      async init(options) {
        onInit?.(options);
        return {
          module: {
            HEAPU8: new Uint8Array(4096),
            wasmExports: {malloc, free() {}},
            _FPDF_LoadMemDocument(_ptr, size) {
              return size === 4 ? 1 : 0;
            },
            _FPDF_GetLastError() {
              return 3;
            },
            _FPDF_GetPageCount(handle) {
              return handle === 1 ? 1 : 0;
            },
            _FPDF_CloseDocument() {},
          },
        };
      },
    },
  };
}

test('loads PDFium from a URL using a Blob and verifies the digest', async () => {
  let initializedBytes;
  let initialized = false;
  const engine = await loadPdfium({
    url: URL,
    expectedSha256: WASM_SHA256,
    fetch: async (requestedUrl) => {
      expect(requestedUrl).toBe(URL);
      return new Response(new Blob([WASM_BYTES]), {status: 200});
    },
    moduleLoader: async () => {
      initialized = true;
      return fakeVendor({
        onInit({wasmBinary}) {
          initializedBytes = new Uint8Array(wasmBinary);
        },
      });
    },
  });

  expect(initialized).toBe(true);
  expect(initializedBytes).toEqual(WASM_BYTES);
  const handle = engine.openDocument(new Uint8Array([0x25, 0x50, 0x44, 0x46]));
  expect(handle).toBe(1);
  expect(engine.pageCount(handle)).toBe(1);
  engine.closeDocument(handle);
});

test('refuses fetched bytes whose digest does not match', async () => {
  let moduleLoaded = false;
  await expect(loadPdfium({
    url: URL,
    expectedSha256: '0'.repeat(64),
    fetch: async () => new Response(new Blob([WASM_BYTES])),
    moduleLoader: async () => {
      moduleLoaded = true;
      return fakeVendor();
    },
  })).rejects.toThrow(/SHA-256 mismatch/);
  expect(moduleLoaded).toBe(false);
});

test('turns an allocation exception into an adapter failure', async () => {
  const engine = await loadPdfium({
    wasmBinary: WASM_BYTES,
    moduleLoader: async () => fakeVendor({
      malloc() {
        throw new Error('allocation exploded');
      },
    }),
  });

  expect(engine.openDocument(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBe(0);
  expect(engine.lastError()).toMatch(/allocation exploded/);
});
