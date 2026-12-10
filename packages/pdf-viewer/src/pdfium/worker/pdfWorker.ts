// Dedicated module worker: no DOM, storage, cookies, or network APIs are used.
// Both WASM binaries arrive from the main thread; even the JavaScript module
// loaders below resolve to statically bundled modules rather than imports.
import {loadPdfium} from 'pdfium-wasm';
import * as facadeModule from '../../../../pdfium-wasm/pkg/pdfium_wasm.js';
import {PDFiumLibrary} from '../../../../pdfium-wasm/vendor/pdfium/pdfium.mjs';
import type {PdfiumDocument, PdfiumPageInfo, PdfiumTextChar} from '../pdfiumRenderer';
import type {PdfPageInfo, PdfTextChar} from '../../types';
import {
  errorMessage,
  tilePixelSize,
  type PdfWorkerRequest,
  type PdfWorkerResponse,
  type PdfWorkerTileResult,
} from './protocol';

const ENGINE_WASM_SHA256 =
  'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

type WorkerScope = {
  onmessage: ((event: MessageEvent<PdfWorkerRequest>) => void) | null;
  postMessage(message: PdfWorkerResponse, transfer?: Transferable[]): void;
  close(): void;
};

const workerScope = self as unknown as WorkerScope;
let document: PdfiumDocument | null = null;

function respond(
  id: number,
  result?: unknown,
  transfer: Transferable[] = [],
): void {
  workerScope.postMessage({id, ok: true, result}, transfer);
}

function isFatalEngineError(error: unknown): boolean {
  if (error instanceof RangeError) return true;
  const candidate = typeof error === 'object' && error !== null
    ? error as {
        name?: unknown;
        code?: unknown;
        type?: unknown;
        abort?: unknown;
        oom?: unknown;
      }
    : {};
  const tags = [candidate.name, candidate.code, candidate.type]
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.toLowerCase());
  if (
    tags.some((tag) =>
      tag === 'runtimeerror' ||
      tag === 'rangeerror' ||
      tag === 'abort' ||
      tag === 'aborterror' ||
      tag === 'oom'
    ) ||
    candidate.abort === true ||
    candidate.oom === true
  ) {
    return true;
  }
  return /unreachable|out of memory|memory access/i.test(errorMessage(error));
}

function mapPageInfo(info: PdfiumPageInfo): PdfPageInfo {
  return {
    widthPt: info.width_pt,
    heightPt: info.height_pt,
    rotation: info.rotation,
    mediaBox: {...info.media_box},
    cropBox: {...info.crop_box},
    userUnit: info.user_unit,
  };
}

function mapTextChar(char: PdfiumTextChar): PdfTextChar {
  return {
    unicode: char.unicode,
    x: char.x,
    y: char.y,
    w: char.w,
    h: char.h,
    size: char.size,
    dir: char.dir,
  };
}

async function openDocument(
  request: Extract<PdfWorkerRequest, {op: 'open'}>,
): Promise<void> {
  if (document !== null) throw new Error('This PDF worker already has a document.');
  const facade = await loadPdfium({
    wasmBinary: request.wasmBinary,
    facadeWasmBinary: request.facadeWasmBinary,
    expectedSha256: ENGINE_WASM_SHA256,
    facadeModuleLoader: async () => facadeModule,
    moduleLoader: async () => ({PDFiumLibrary}),
  });
  document = facade.open_document(new Uint8Array(request.bytes));
  respond(request.id, {pageCount: document.page_count()});
}

function renderTile(
  request: Extract<PdfWorkerRequest, {op: 'renderTile'}>,
): void {
  if (document === null) throw new Error('The PDF document is not open.');
  const size = tilePixelSize(request.clip, request.scale, request.rotation);
  const rgba = document.render_tile(
    request.page,
    request.clip,
    request.scale,
    request.rotation,
  );
  if (rgba.byteLength !== size.width * size.height * 4) {
    throw new Error('The PDF engine returned invalid tile data.');
  }

  const result: PdfWorkerTileResult = {...size};
  if (
    typeof OffscreenCanvas !== 'undefined' &&
    typeof OffscreenCanvas.prototype.transferToImageBitmap === 'function' &&
    typeof ImageBitmap !== 'undefined'
  ) {
    const canvas = new OffscreenCanvas(size.width, size.height);
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('Unable to acquire a PDF tile canvas.');
    const imageData = context.createImageData(size.width, size.height);
    imageData.data.set(rgba);
    context.putImageData(imageData, 0, 0);
    result.bitmap = canvas.transferToImageBitmap();
    respond(request.id, result, [result.bitmap]);
    return;
  }

  // Copy WASM-owned memory before transferring it to the main thread.
  result.rgba = rgba.slice().buffer;
  respond(request.id, result, [result.rgba]);
}

workerScope.onmessage = (event: MessageEvent<PdfWorkerRequest>): void => {
  const request = event.data;
  if (request.op === 'close') {
    try {
      document?.free();
      document = null;
      respond(request.id, undefined);
    } finally {
      workerScope.close();
    }
    return;
  }

  void (async () => {
    try {
      switch (request.op) {
        case 'open':
          await openDocument(request);
          break;
        case 'pageInfo':
          if (document === null) throw new Error('The PDF document is not open.');
          respond(request.id, mapPageInfo(document.page_info(request.page)));
          break;
        case 'renderTile':
          renderTile(request);
          break;
        case 'textPage':
          if (document === null) throw new Error('The PDF document is not open.');
          respond(
            request.id,
            document.text_page(request.page).map(mapTextChar),
          );
          break;
      }
    } catch (error: unknown) {
      const details = typeof error === 'object' && error !== null
        ? error as {name?: unknown; code?: unknown}
        : {};
      const errorName = typeof details.name === 'string' && details.name !== 'Error'
        ? details.name
        : undefined;
      const errorCode = typeof details.code === 'string' ? details.code : undefined;
      workerScope.postMessage({
        id: request.id,
        ok: false,
        error: errorMessage(error),
        ...(errorName === undefined ? {} : {errorName}),
        ...(errorCode === undefined ? {} : {errorCode}),
        ...(isFatalEngineError(error) ? {fatal: true} : {}),
      });
    }
  })();
};
