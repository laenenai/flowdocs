import type {PdfPageInfo, PdfRect, PdfTextChar} from './types';

/**
 * An open PDF document. Page indexes are 0-based and geometry is in PDF
 * user space points. The viewer closes the handle exactly once when the
 * document stops being displayed; implementations must tolerate no use
 * after `close()`.
 */
export interface PdfDocumentHandle {
  pageCount(): number;
  pageInfo(page: number): Promise<PdfPageInfo>;
  renderTile(
    page: number,
    clip: PdfRect,
    scale: number,
    rotation: number,
  ): Promise<ImageBitmap | ImageData>;
  textPage(page: number): Promise<PdfTextChar[]>;
  close(): void;
}

/**
 * The injected engine contract. The viewer shell only knows this interface;
 * the default implementation lazy-loads its WASM module and a host can
 * substitute any engine — or a test double — without touching the shell.
 */
export interface PdfRenderer {
  open(bytes: ArrayBuffer | Uint8Array): Promise<PdfDocumentHandle>;
}

/**
 * Lazily supplies a renderer, so a host only builds (and downloads) the
 * engine when a document is actually opened.
 */
export type PdfRendererFactory = () => PdfRenderer | Promise<PdfRenderer>;
