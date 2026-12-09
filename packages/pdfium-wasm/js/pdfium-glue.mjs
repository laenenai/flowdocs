// JavaScript bridge between the Rust PDF facade (wasm-bindgen exports in
// packages/pdfium-wasm/src/lib.rs) and the pinned PDFium WASM build.
//
// This file contains no Node built-in imports: callers inject the engine wasm
// bytes directly, or supply a URL and expected SHA-256 for a browser/worker
// fetch. The host registers the returned engine through the facade's
// init_engine export. From then on Rust drives PDFium through the small sync
// surface below; everything PDFium-related stays behind the coarse facade.
//
// The document open/close sequence mirrors the MIT-licensed loader in
// @hyzyla/pdfium: copy bytes into PDFium's heap, call FPDF_LoadMemDocument,
// and map FPDF_GetLastError to a message. It is synchronous because the
// facade's open_document is synchronous.

// PDFium FPDF_LASTERR values, from @hyzyla/pdfium's FPDFErrorCode constants.
const FPDF_ERROR_MESSAGES = {
  1: 'Unknown error',
  2: 'File not found or could not be opened',
  3: 'File not in PDF format or corrupted',
  4: 'Password required or incorrect password',
  5: 'Unsupported security scheme',
  6: 'Page not found or content error',
};

// Loads the PDFium engine without relying on Node or host filesystem I/O.
//
// Direct injection:
//   await loadPdfium({wasmBinary})
// Browser or worker:
//   await loadPdfium({url, expectedSha256})
//
// `fetch` and `moduleLoader` are optional dependency-injection points for
// tests and bundlers. The default module loader is browser-compatible ESM.
export async function loadPdfium({
  wasmBinary,
  url,
  expectedSha256,
  fetch: fetchWasm = globalThis.fetch,
  moduleLoader = defaultModuleLoader,
} = {}) {
  if (url !== undefined) {
    if (wasmBinary !== undefined) {
      throw new TypeError('supply either wasmBinary or url, not both');
    }
    if (typeof expectedSha256 !== 'string') {
      throw new TypeError('expectedSha256 is required when fetching a PDFium URL');
    }
    if (typeof fetchWasm !== 'function') {
      throw new TypeError('a fetch implementation is required for url loading');
    }
    const response = await fetchWasm(url);
    if (!response.ok) {
      throw new Error(`unable to fetch PDFium wasm: HTTP ${response.status}`);
    }
    wasmBinary = await response.arrayBuffer();
  }
  if (wasmBinary === undefined) {
    throw new TypeError('wasmBinary or url is required');
  }

  const bytes = asBytes(wasmBinary);
  if (expectedSha256 !== undefined) {
    await verifySha256(bytes, expectedSha256);
  }
  const {PDFiumLibrary} = await moduleLoader();
  const library = await PDFiumLibrary.init({wasmBinary: bytes});
  return createEngine(library.module);
}

async function defaultModuleLoader() {
  // Importing a URL string leaves this module free of Node built-ins while
  // allowing browser and worker callers to resolve the vendored ESM bundle.
  return import(new URL('../vendor/pdfium/pdfium.mjs', import.meta.url).href);
}

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('wasmBinary must be an ArrayBuffer or ArrayBuffer view');
}

async function verifySha256(bytes, expectedSha256) {
  if (!/^[0-9a-fA-F]{64}$/.test(expectedSha256)) {
    throw new TypeError('expectedSha256 must be a 64-character SHA-256 hex digest');
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('PDFium wasm verification requires Web Crypto SHA-256 support');
  }
  const digest = await subtle.digest('SHA-256', bytes);
  const actual = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(`PDFium WASM SHA-256 mismatch: expected ${expectedSha256}, received ${actual}`);
  }
}

function createEngine(module) {
  const documents = new Map();
  let nextHandle = 1;
  let lastError = '';

  const rememberException = (error) => {
    lastError = `the PDFium engine threw ${String(error)}`;
  };

  return {
    // Opens a document from raw bytes. Returns a nonzero facade handle, or 0
    // on any allocation, parsing, or runtime failure with a message in
    // lastError(). No engine exception escapes this adapter.
    openDocument(bytes) {
      if (bytes.length === 0) {
        lastError = 'the PDF data is empty';
        return 0;
      }
      let ptr = 0;
      let succeeded = false;
      try {
        // Allocation deliberately lives inside the guarded section: a failed
        // malloc is an OpenFailed document attempt, never an escaping error.
        ptr = module.wasmExports.malloc(bytes.length);
        if (ptr === 0) throw new Error('out of memory');
        module.HEAPU8.set(bytes, ptr);
        const idx = module._FPDF_LoadMemDocument(ptr, bytes.length, 0);
        if (idx === 0) {
          const code = module._FPDF_GetLastError();
          lastError = FPDF_ERROR_MESSAGES[code] ?? `PDF loading failed with error code ${code}`;
          return 0;
        }
        const handle = nextHandle++;
        documents.set(handle, {ptr, idx});
        succeeded = true;
        return handle;
      } catch (error) {
        rememberException(error);
        return 0;
      } finally {
        if (ptr !== 0 && !succeeded) {
          try {
            module.wasmExports.free(ptr);
          } catch (error) {
            // Preserve the load error while making the cleanup failure visible.
            lastError = `${lastError}; freeing the failed document buffer also threw ${String(error)}`;
          }
        }
      }
    },

    // Reason for the most recent engine failure.
    lastError() {
      return lastError;
    },

    // Number of pages; 0 for a document that opened with no pages or failure.
    pageCount(handle) {
      const doc = documents.get(handle);
      if (doc === undefined) {
        lastError = `unknown document handle ${handle}`;
        return 0;
      }
      try {
        return module._FPDF_GetPageCount(doc.idx);
      } catch (error) {
        rememberException(error);
        return 0;
      }
    },

    // Closes the document and frees its scratch buffer, mirroring the
    // upstream destroy() sequence: FPDF_CloseDocument first, then free.
    closeDocument(handle) {
      const doc = documents.get(handle);
      if (doc === undefined) return;
      documents.delete(handle);
      try {
        module._FPDF_CloseDocument(doc.idx);
      } catch (error) {
        rememberException(error);
      }
      try {
        module.wasmExports.free(doc.ptr);
      } catch (error) {
        rememberException(error);
      }
    },
  };
}
