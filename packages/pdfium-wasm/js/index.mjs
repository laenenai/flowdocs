// Public package entry for the coarse PDF facade. The vendored engine is
// gitignored: run `node scripts/pdfium/fetch-pdfium.mjs` before loading with
// the default artifacts, and `npm run build -w pdfium-wasm` after Rust changes.
// Browser/worker callers may instead supply the engine URL + expectedSha256 and
// a facadeUrl, keeping all network and storage policy in the host application.
import {loadPdfium as loadPdfiumEngine} from './pdfium-glue.mjs';

const FACADE_MODULE_URL = new URL('../pkg/pdfium_wasm.js', import.meta.url);
const FACADE_WASM_URL = new URL('../pkg/pdfium_wasm_bg.wasm', import.meta.url);
const ENGINE_MODULE_URL = new URL('../vendor/pdfium/pdfium.mjs', import.meta.url);
const ENGINE_WASM_URL = new URL('../vendor/pdfium/pdfium.wasm', import.meta.url);
const ENGINE_WASM_SHA256 = 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

export {PdfDocument, facadeVersion, init_engine, open_document} from '../pkg/pdfium_wasm.js';

/** A missing generated or vendored artifact, with its setup remedy. */
export class PdfiumArtifactError extends Error {
  constructor(artifacts, options = {}) {
    const paths = Array.isArray(artifacts) ? artifacts : [artifacts];
    super(
      `PDFium WASM artifact missing: ${paths.join(', ')}. ` +
      'Run `node scripts/pdfium/fetch-pdfium.mjs` to fetch the vendored engine and ' +
      '`npm run build -w pdfium-wasm` to build the facade, or inject the artifacts explicitly.',
      options,
    );
    this.name = 'PdfiumArtifactError';
    this.code = 'PdfiumArtifactMissing';
    this.artifacts = paths;
  }
}

/**
 * Instantiates the facade, loads and verifies PDFium, registers the engine, and
 * returns the wasm-bindgen facade (`open_document`, `PdfDocument`, and peers).
 *
 * @param {object} [options]
 * @param {BufferSource} [options.wasmBinary] injected PDFium engine bytes
 * @param {string | URL} [options.url] PDFium engine URL (alternative to bytes)
 * @param {string} [options.expectedSha256] required with a caller-supplied URL
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {() => Promise<object>} [options.moduleLoader] PDFium JS module loader
 * @param {BufferSource} [options.facadeWasmBinary] injected facade WASM bytes
 * @param {string | URL | Request} [options.facadeUrl] browser facade WASM URL
 * @param {() => Promise<object>} [options.facadeModuleLoader]
 * @param {(path: URL) => Promise<Uint8Array>} [options.readFile] Node artifact reader
 * @returns {Promise<typeof import('../pkg/pdfium_wasm.js')>}
 */
export async function loadPdfium({
  wasmBinary,
  url,
  expectedSha256,
  fetch,
  moduleLoader,
  facadeWasmBinary,
  facadeUrl,
  facadeModuleLoader = defaultFacadeModuleLoader,
  readFile = defaultReadFile,
} = {}) {
  // Resolve local inputs before initializing either module, so a missing
  // vendored binary cannot leave a half-initialized facade behind.
  if (wasmBinary === undefined && url === undefined) {
    if (isNode()) {
      wasmBinary = await readArtifact(ENGINE_WASM_URL, readFile);
    } else {
      url = ENGINE_WASM_URL;
      expectedSha256 ??= ENGINE_WASM_SHA256;
    }
  }

  let facadeInput = facadeWasmBinary ?? facadeUrl;
  if (facadeInput === undefined) {
    facadeInput = isNode()
      ? await readArtifact(FACADE_WASM_URL, readFile)
      : FACADE_WASM_URL;
  }

  const facade = await facadeModuleLoader();
  await facade.default({module_or_path: facadeInput});
  const engine = await loadPdfiumEngine({
    wasmBinary,
    url,
    expectedSha256,
    fetch,
    moduleLoader: moduleLoader ?? defaultEngineModuleLoader,
  });
  facade.init_engine(engine);
  return facade;
}

function isNode() {
  return typeof process !== 'undefined' && Boolean(process.versions?.node);
}

async function defaultReadFile(path) {
  const {readFile} = await import('node:fs/promises');
  return readFile(path);
}

async function readArtifact(path, readFile) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new PdfiumArtifactError(path.href ?? String(path), {cause: error});
    }
    throw error;
  }
}

async function defaultFacadeModuleLoader() {
  try {
    return await import(FACADE_MODULE_URL.href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new PdfiumArtifactError(FACADE_MODULE_URL.href, {cause: error});
    }
    throw error;
  }
}

async function defaultEngineModuleLoader() {
  try {
    return await import(ENGINE_MODULE_URL.href);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new PdfiumArtifactError(ENGINE_MODULE_URL.href, {cause: error});
    }
    throw error;
  }
}
