export {PdfDocument, facadeVersion, init_engine, open_document} from '../pkg/pdfium_wasm.js';

export type PdfiumFacade = typeof import('../pkg/pdfium_wasm.js');

export interface LoadPdfiumOptions {
  /** Injected PDFium engine bytes; mutually exclusive with `url`. */
  wasmBinary?: BufferSource;
  /** PDFium engine URL; a caller-supplied URL requires `expectedSha256`. */
  url?: string | URL;
  expectedSha256?: string;
  fetch?: typeof globalThis.fetch;
  /** Overrides the vendored PDFium JavaScript module (for hosts and tests). */
  moduleLoader?: () => Promise<object>;
  /** Injected Rust facade WASM bytes. */
  facadeWasmBinary?: BufferSource;
  /** Browser URL for the Rust facade WASM. */
  facadeUrl?: string | URL | Request;
  facadeModuleLoader?: () => Promise<PdfiumFacade>;
  /** Overrides the default `node:fs/promises.readFile` artifact reader. */
  readFile?: (path: URL) => Promise<Uint8Array>;
}

export declare class PdfiumArtifactError extends Error {
  readonly code: 'PdfiumArtifactMissing';
  readonly artifacts: string[];
}

/** Initializes PDFium and returns the initialized coarse PDF facade. */
export declare function loadPdfium(options?: LoadPdfiumOptions): Promise<PdfiumFacade>;
