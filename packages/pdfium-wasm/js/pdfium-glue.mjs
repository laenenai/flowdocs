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

import {checkDecodedStreamLimits, ResourceLimitError} from './resource-limits.mjs';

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

function deviceClipBounds(x, y, w, h, scale) {
  const left = Math.round(x * scale);
  const right = Math.round((x + w) * scale);
  const bottom = Math.round(y * scale);
  const top = Math.round((y + h) * scale);
  return {left, right, bottom, top, width: right - left, height: top - bottom};
}

function tileDisplayRect(pageWidth, pageHeight, clip, scale, rotation) {
  const deviceWidth = Math.round(pageWidth * scale);
  const deviceHeight = Math.round(pageHeight * scale);
  const right = deviceWidth - clip.right;
  const top = deviceHeight - clip.top;
  switch (rotation) {
    case 0:
      return [-clip.left, -top, deviceWidth, deviceHeight, 0];
    case 90:
      return [-clip.bottom, -clip.left, deviceHeight, deviceWidth, 1];
    case 180:
      return [-right, -clip.bottom, deviceWidth, deviceHeight, 2];
    case 270:
      return [-top, -right, deviceHeight, deviceWidth, 3];
    default:
      throw new Error('rotation must be normalized to 0, 90, 180, or 270');
  }
}

function createEngine(module) {
  const documents = new Map();
  let nextHandle = 1;
  let lastError = '';
  let lastErrorCode = 'OpenFailed';

  const rememberException = (error) => {
    lastError = `the PDFium engine threw ${String(error)}`;
  };

  return {
    // Opens a document from raw bytes. Returns a nonzero facade handle, or 0
    // on any allocation, parsing, or runtime failure with a message in
    // lastError(). No engine exception escapes this adapter.
    openDocument(bytes) {
      lastErrorCode = 'OpenFailed';
      if (bytes.length === 0) {
        lastError = 'the PDF data is empty';
        return 0;
      }
      let ptr = 0;
      let succeeded = false;
      try {
        checkDecodedStreamLimits(bytes);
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
        if (error instanceof ResourceLimitError || error?.code === 'ResourceLimitExceeded') {
          lastError = error.message.replace(/^ResourceLimitExceeded: /, '');
          lastErrorCode = 'ResourceLimitExceeded';
        } else if (error?.code === 'UnsupportedStreamSyntax') {
          lastError = `UnsupportedStreamSyntax: ${error.message}`;
        } else {
          rememberException(error);
        }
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

    // Stable failure classification for the open path. This deliberately does
    // not require Rust to parse the human-readable message.
    lastErrorCode() {
      return lastErrorCode;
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

    // Reads a page's dimensions, rotation, and media/crop boxes. Returns
    // null on failure with a message in lastError(). Rotation is reported
    // in clockwise degrees; boxes are bottom-left-origin {x, y, w, h} in PDF
    // points.
    //
    // The vendored PDFium build writes its box out-params as 32-bit floats
    // (one value per pointer), and FPDFPage_GetCropBox returns false when
    // the page omits the entry — the facade contract then reports the media
    // box, matching the PageInfo type. FPDF_GetPageWidth/Height already
    // return the post-rotation size.
    pageInfo(handle, page) {
      const doc = documents.get(handle);
      if (doc === undefined) {
        lastError = `unknown document handle ${handle}`;
        return null;
      }

      let pageIdx = 0;
      let boxPtr = 0;
      try {
        pageIdx = module._FPDF_LoadPage(doc.idx, page);
        if (pageIdx === 0) throw new Error(`unable to load page ${page}`);

        // FPDFPage_GetRotation reports clockwise quarter turns; the facade
        // surface exposes degrees.
        const rotation = module._FPDFPage_GetRotation(pageIdx) * 90;
        boxPtr = module.wasmExports.malloc(4 * Float32Array.BYTES_PER_ELEMENT);
        if (boxPtr === 0) throw new Error('out of memory');
        const readBox = (getter, name) => {
          if (!getter(pageIdx, boxPtr, boxPtr + 4, boxPtr + 8, boxPtr + 12)) return null;
          const slots = module.HEAPF32;
          const left = slots[boxPtr / 4];
          const bottom = slots[boxPtr / 4 + 1];
          const right = slots[boxPtr / 4 + 2];
          const top = slots[boxPtr / 4 + 3];
          if (![left, bottom, right, top].every(Number.isFinite)) {
            throw new Error(`the ${name} of page ${page} is not finite`);
          }
          return {x: left, y: bottom, w: right - left, h: top - bottom};
        };
        const mediaBox = readBox(module._FPDFPage_GetMediaBox, 'media box');
        if (mediaBox === null) throw new Error(`unable to read the media box of page ${page}`);
        return {
          widthPt: module._FPDF_GetPageWidth(pageIdx),
          heightPt: module._FPDF_GetPageHeight(pageIdx),
          rotation,
          mediaBox,
          cropBox: readBox(module._FPDFPage_GetCropBox, 'crop box') ?? mediaBox,
          // PDFium's public API has no /UserUnit query; the facade reports
          // the PDF default, which the contract documents as "usually 1.0".
          userUnit: 1,
        };
      } catch (error) {
        rememberException(error);
        return null;
      } finally {
        if (boxPtr !== 0) {
          try {
            module.wasmExports.free(boxPtr);
          } catch (error) {
            rememberException(error);
          }
        }
        if (pageIdx !== 0) {
          try {
            module._FPDF_ClosePage(pageIdx);
          } catch (error) {
            rememberException(error);
          }
        }
      }
    },

    // Renders a PDF-point clip into a new bitmap. The display rect maps PDF's
    // bottom-left coordinates into top-left bitmap coordinates and includes
    // the requested clockwise rotation. Returns [bitmap, RGBA view]; Rust
    // copies the view before calling releaseBitmap, avoiding a JS-owned pixel
    // buffer. Failure paths release the page and bitmap immediately.
    renderTile(handle, page, x, y, w, h, scale, rotation) {
      const doc = documents.get(handle);
      if (doc === undefined) {
        lastError = `unknown document handle ${handle}`;
        return null;
      }
      if (![x, y, w, h, scale].every(Number.isFinite) || w <= 0 || h <= 0 || scale <= 0) {
        lastError = 'invalid clip or scale';
        return null;
      }
      if (rotation % 90 !== 0) {
        lastError = 'rotation must be a multiple of 90 degrees';
        return null;
      }
      const deviceClip = deviceClipBounds(x, y, w, h, scale);
      const swapDimensions = rotation === 90 || rotation === 270;
      const width = swapDimensions ? deviceClip.height : deviceClip.width;
      const height = swapDimensions ? deviceClip.width : deviceClip.height;
      if (
        width <= 0 ||
        height <= 0 ||
        width > 0x7fffffff ||
        height > 0x7fffffff ||
        width * height * 4 > 0x7fffffff
      ) {
        lastError = 'the rendered tile dimensions are invalid or too large';
        return null;
      }

      let pageIdx = 0;
      let bitmap = 0;
      let keepBitmap = false;
      try {
        pageIdx = module._FPDF_LoadPage(doc.idx, page);
        if (pageIdx === 0) throw new Error(`unable to load page ${page}`);

        // BGRA with an alpha channel, filled opaque white like pdftoppm.
        bitmap = module._FPDFBitmap_Create(width, height, 1);
        if (bitmap === 0) throw new Error('unable to allocate the PDFium bitmap');
        module._FPDFBitmap_FillRect(bitmap, 0, 0, width, height, 0xffffffff);
        const display = tileDisplayRect(
          module._FPDF_GetPageWidth(pageIdx),
          module._FPDF_GetPageHeight(pageIdx),
          deviceClip,
          scale,
          rotation,
        );
        // FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER. The latter asks PDFium to emit
        // RGBA directly, so no intermediate JS allocation or channel loop is
        // needed. PDFium clips the full-page display rect to our bitmap.
        module._FPDF_RenderPageBitmap(bitmap, pageIdx, ...display, 1 | 16);

        const buffer = module._FPDFBitmap_GetBuffer(bitmap);
        const stride = module._FPDFBitmap_GetStride(bitmap);
        if (buffer === 0 || stride !== width * 4) {
          throw new Error('PDFium returned a non-contiguous RGBA bitmap buffer');
        }

        // Closing the page before creating the view also ensures subsequent
        // PDFium activity cannot grow memory and detach it before Rust copies.
        module._FPDF_ClosePage(pageIdx);
        pageIdx = 0;
        keepBitmap = true;
        const rgba = module.HEAPU8.subarray(buffer, buffer + width * height * 4);
        return [bitmap, rgba];
      } catch (error) {
        rememberException(error);
        return null;
      } finally {
        if (bitmap !== 0 && !keepBitmap) {
          try {
            module._FPDFBitmap_Destroy(bitmap);
          } catch (error) {
            rememberException(error);
          }
        }
        if (pageIdx !== 0) {
          try {
            module._FPDF_ClosePage(pageIdx);
          } catch (error) {
            rememberException(error);
          }
        }
      }
    },

    // Extracts characters in PDFium's native order. Each row contains Unicode,
    // a bottom-left-origin bounding box, font size, and direction in degrees.
    // The caller filters non-scalar Unicode and copies the rows into Rust.
    textPage(handle, page) {
      const doc = documents.get(handle);
      if (doc === undefined) {
        lastError = `unknown document handle ${handle}`;
        return null;
      }

      let pageIdx = 0;
      let textIdx = 0;
      let boundsPtr = 0;
      try {
        pageIdx = module._FPDF_LoadPage(doc.idx, page);
        if (pageIdx === 0) throw new Error(`unable to load page ${page}`);
        textIdx = module._FPDFText_LoadPage(pageIdx);
        if (textIdx === 0) throw new Error(`unable to load text for page ${page}`);
        const count = module._FPDFText_CountChars(textIdx);
        if (count < 0) throw new Error(`unable to count text characters on page ${page}`);

        // FPDFText_GetCharBox writes left, right, bottom, and top doubles.
        boundsPtr = module.wasmExports.malloc(4 * Float64Array.BYTES_PER_ELEMENT);
        if (boundsPtr === 0) throw new Error('out of memory');
        const chars = [];
        for (let index = 0; index < count; index++) {
          const unicode = module._FPDFText_GetUnicode(textIdx, index);
          if (!module._FPDFText_GetCharBox(
            textIdx,
            index,
            boundsPtr,
            boundsPtr + 8,
            boundsPtr + 16,
            boundsPtr + 24,
          )) {
            throw new Error(`unable to read character box ${index} on page ${page}`);
          }
          const bounds = module.HEAPF64.subarray(boundsPtr / 8, boundsPtr / 8 + 4);
          const [left, right, bottom, top] = bounds;
          chars.push([
            unicode,
            left,
            bottom,
            right - left,
            top - bottom,
            module._FPDFText_GetFontSize(textIdx, index),
            module._FPDFText_GetCharAngle(textIdx, index) * 180 / Math.PI,
          ]);
        }
        return chars;
      } catch (error) {
        rememberException(error);
        return null;
      } finally {
        if (boundsPtr !== 0) {
          try {
            module.wasmExports.free(boundsPtr);
          } catch (error) {
            rememberException(error);
          }
        }
        if (textIdx !== 0) {
          try {
            module._FPDFText_ClosePage(textIdx);
          } catch (error) {
            rememberException(error);
          }
        }
        if (pageIdx !== 0) {
          try {
            module._FPDF_ClosePage(pageIdx);
          } catch (error) {
            rememberException(error);
          }
        }
      }
    },

    // Releases the engine-owned bitmap after Rust has copied its RGBA view.
    releaseBitmap(bitmap) {
      if (bitmap === 0) return;
      try {
        module._FPDFBitmap_Destroy(bitmap);
      } catch (error) {
        rememberException(error);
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
