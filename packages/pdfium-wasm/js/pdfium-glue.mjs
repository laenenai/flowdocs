// JavaScript bridge between the Rust PDF facade (wasm-bindgen exports in
// packages/pdfium-wasm/src/lib.rs) and the pinned PDFium WASM build vendored
// under packages/pdfium-wasm/vendor/pdfium.
//
// The Rust facade registers one engine object here (see `createPdfiumEngine`)
// through the wasm module's `init_engine` export. From then on Rust drives
// PDFium through the small sync surface below; everything PDFium-related stays
// behind the coarse facade contract.
//
// The document open/close sequence mirrors the loader in @hyzyla/pdfium
// (MIT-licensed, see vendor/pdfium/LICENSE.md): copy the bytes into PDFium's
// heap, call FPDF_LoadMemDocument, and map FPDF_GetLastError to a message.
// It is synchronous because the facade's open_document is synchronous.
import {readFile} from 'node:fs/promises';

// PDFium FPDF_LASTERR values, from @hyzyla/pdfium's FPDFErrorCode constants.
const FPDF_ERROR_MESSAGES = {
  1: 'Unknown error',
  2: 'File not found or could not be opened',
  3: 'File not in PDF format or corrupted',
  4: 'Password required or incorrect password',
  5: 'Unsupported security scheme',
  6: 'Page not found or content error',
};

let enginePromise;

// Returns the engine object the Rust facade expects: openDocument, lastError,
// pageCount, and closeDocument, all synchronous. Loads the vendored PDFium
// module once per process; byte validation is deliberately left to PDFium.
export async function createPdfiumEngine() {
  enginePromise ??= buildEngine();
  return enginePromise;
}

async function buildEngine() {
  // The vendored module and wasm are SHA-256-verified by
  // scripts/pdfium/fetch-pdfium.mjs before they can be used here.
  const {PDFiumLibrary} = await import('../vendor/pdfium/pdfium.mjs');
  const wasmBinary = await readFile(new URL('../vendor/pdfium/pdfium.wasm', import.meta.url));
  const library = await PDFiumLibrary.init({wasmBinary});
  const module = library.module;

  const documents = new Map();
  let nextHandle = 1;
  let lastError = '';

  return {
    // Opens a document from raw bytes. Returns a nonzero facade handle, or 0
    // on failure with a human-readable reason in lastError().
    openDocument(bytes) {
      if (bytes.length === 0) {
        lastError = 'the PDF data is empty';
        return 0;
      }
      const ptr = module.wasmExports.malloc(bytes.length);
      let idx = 0;
      try {
        module.HEAPU8.set(bytes, ptr);
        idx = module._FPDF_LoadMemDocument(ptr, bytes.length, 0);
      } catch (error) {
        module.wasmExports.free(ptr);
        lastError = `the PDFium engine threw ${String(error)}`;
        return 0;
      }
      if (idx === 0) {
        module.wasmExports.free(ptr);
        const code = module._FPDF_GetLastError();
        lastError = FPDF_ERROR_MESSAGES[code] ?? `PDF loading failed with error code ${code}`;
        return 0;
      }
      const handle = nextHandle++;
      documents.set(handle, {ptr, idx});
      return handle;
    },

    // Reason for the most recent openDocument failure.
    lastError() {
      return lastError;
    },

    // Number of pages; 0 for a document that opened with no pages.
    pageCount(handle) {
      const doc = documents.get(handle);
      if (doc === undefined) {
        lastError = `unknown document handle ${handle}`;
        return 0;
      }
      return module._FPDF_GetPageCount(doc.idx);
    },

    // Closes the document and frees its scratch buffer, mirroring the
    // upstream destroy() sequence: FPDF_CloseDocument first, then free.
    closeDocument(handle) {
      const doc = documents.get(handle);
      if (doc === undefined) return;
      documents.delete(handle);
      module._FPDF_CloseDocument(doc.idx);
      module.wasmExports.free(doc.ptr);
    },
  };
}
