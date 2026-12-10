// Lazy adapter between the `pdfium-wasm` workspace package and the `PdfRenderer`
// contract from `renderer.ts`. The facade is deliberately coarse and snake_case
// (`open_document`, `page_count`, `page_info`, `render_tile`, `text_page`). This
// module owns the explicit main-thread fallback; `worker/pdfWorker` owns the same
// mapping inside the isolated default renderer, keeping the viewer engine-agnostic.
//
// Laziness contract: the fallback engine is imported only inside
// `loadPdfiumModule`, which runs on the first `open()`, never at module scope.
// The default worker imports the engine only in its separately emitted entry,
// so a host that renders no PDF block never downloads the engine (see
// `lazy.test.ts`, which mocks this module to keep that proof covering it).
import type {PdfDocumentHandle, PdfRenderer} from '../renderer';
import type {PdfPageInfo, PdfRect, PdfTextChar} from '../types';
import {createWorkerPdfRenderer} from './worker/workerRenderer';

/**
 * Bare specifier of the workspace engine package. Exported so hosts can wire
 * an import map or a bundler alias for the lazy import below.
 */
export const PDFIUM_MODULE_ID = 'pdfium-wasm';

/**
 * Axis-aligned rectangle in PDF points: the facade's clip shape and the
 * shape of the boxes inside {@link PdfiumPageInfo}. Structurally identical
 * to the contract's `PdfRect`, so clips pass through unmapped.
 */
export type PdfiumRect = PdfRect;

/** snake_case page record returned by the facade's `page_info`. */
export type PdfiumPageInfo = {
  width_pt: number;
  height_pt: number;
  rotation: number;
  media_box: PdfiumRect;
  crop_box: PdfiumRect;
  user_unit: number;
};

/** One snake_case character record returned by the facade's `text_page`. */
export type PdfiumTextChar = {
  unicode: number;
  x: number;
  y: number;
  w: number;
  h: number;
  size: number;
  dir: number;
};

/**
 * An open document in the facade: the wasm-bindgen `PdfDocument` class.
 * Method names keep the facade's snake_case surface so the mapping to the
 * contract lives in this module alone.
 */
export type PdfiumDocument = {
  page_count(): number;
  page_info(page: number): PdfiumPageInfo;
  render_tile(
    page: number,
    clip: PdfiumRect,
    scale: number,
    rotation: number,
  ): Uint8Array;
  text_page(page: number): PdfiumTextChar[];
  /** Releases the document: the wasm-bindgen `free()` runs the drop path. */
  free(): void;
};

/**
 * The coarse `pdfium-wasm` facade module. Its entry point owns engine
 * initialization (registering the PDFium WASM build); this adapter only
 * calls `open_document` and the document methods.
 */
export type PdfiumModule = {
  /** Parses raw PDF bytes or throws the facade's typed error. */
  open_document(bytes: Uint8Array): PdfiumDocument;
};

/** Options for {@link createPdfiumRenderer}. */
export type CreatePdfiumRendererOptions = {
  /**
   * Supplies the facade module to the explicit main-thread fallback, so tests
   * inject a fake and hosts control how the engine is loaded there.
   */
  loadModule?: () => Promise<PdfiumModule>;
  /** Set to false to opt into main-thread rendering. Defaults to a worker. */
  worker?: boolean;
  /** Overrides worker construction, principally for hosts and tests. */
  workerFactory?: () => Worker;
};

/**
 * Loads the WASM facade; the only place the engine can enter the package.
 * The workspace package is expected to expose a self-initializing entry
 * with `open_document` (the spike's two-step `init_engine` wiring belongs
 * to that package, not to every consumer). Until it does, hosts inject
 * `loadModule`.
 */
async function loadPdfiumModule(): Promise<PdfiumModule> {
  // The specifier rides a variable on purpose. A string literal would let
  // bundlers trace `pdfium-wasm` into the entry's import graph and would
  // hard-fail typecheck and build in any workspace checkout that does not
  // carry the Rust crate, defeating the rule that the engine stays a
  // runtime-only, host-controlled dependency. Hosts make the bare
  // specifier resolvable (import map, bundler alias) or inject
  // `loadModule`.
  const engineModuleId: string = PDFIUM_MODULE_ID;
  const loaded: unknown = await import(engineModuleId);
  return loaded as PdfiumModule;
}

/** Maps the facade's snake_case page record to the contract. */
function mapPageInfo(info: PdfiumPageInfo): PdfPageInfo {
  return {
    widthPt: info.width_pt,
    heightPt: info.height_pt,
    rotation: info.rotation,
    mediaBox: {
      x: info.media_box.x,
      y: info.media_box.y,
      w: info.media_box.w,
      h: info.media_box.h,
    },
    cropBox: {
      x: info.crop_box.x,
      y: info.crop_box.y,
      w: info.crop_box.w,
      h: info.crop_box.h,
    },
    userUnit: info.user_unit,
  };
}

/** Copies a facade character record into the contract's plain object. */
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

/**
 * Device-pixel size of a rendered tile. The facade returns pixels without
 * dimensions, so the adapter reproduces the facade's geometry
 * (`deviceClipBounds` in `packages/pdfium-wasm`): clip edges are rounded
 * to device pixels, and quarter turns swap the axes.
 */
function tilePixelSize(
  clip: PdfRect,
  scale: number,
  rotation: number,
): {width: number; height: number} {
  const left = Math.round(clip.x * scale);
  const right = Math.round((clip.x + clip.w) * scale);
  const bottom = Math.round(clip.y * scale);
  const top = Math.round((clip.y + clip.h) * scale);
  // Rust's `rem_euclid(360)` normalization; the facade swaps only on 90/270.
  const quarter = ((rotation % 360) + 360) % 360;
  const swaps = quarter === 90 || quarter === 270;
  const width = right - left;
  const height = top - bottom;
  return swaps ? {width: height, height: width} : {width, height};
}

/** Shapes the facade's RGBA bytes into an `ImageData` tile. */
function rgbaToImageData(
  rgba: Uint8Array,
  size: {width: number; height: number},
): ImageData {
  const {width, height} = size;
  const expectedBytes = width * height * 4;
  if (rgba.length !== expectedBytes) {
    throw new Error(
      `the PDF engine returned ${rgba.length} tile bytes; expected ${expectedBytes} for a ${width}x${height} tile`,
    );
  }
  // Copy element-wise: `new Uint8ClampedArray(view)` copies, so the tile
  // never aliases a wasm-backed buffer that the next engine call detaches.
  return new ImageData(new Uint8ClampedArray(rgba), width, height);
}

/** Wraps one facade document in the contract's handle. */
function createHandle(document: PdfiumDocument): PdfDocumentHandle {
  let closed = false;

  const assertOpen = (operation: string): void => {
    if (closed) {
      throw new Error(`the PDF document is closed; ${operation} is unavailable`);
    }
  };

  return {
    pageCount() {
      assertOpen('pageCount');
      return document.page_count();
    },
    async pageInfo(page) {
      assertOpen('pageInfo');
      return mapPageInfo(document.page_info(page));
    },
    async renderTile(page, clip, scale, rotation) {
      assertOpen('renderTile');
      const rgba = document.render_tile(page, clip, scale, rotation);
      return rgbaToImageData(rgba, tilePixelSize(clip, scale, rotation));
    },
    async textPage(page) {
      assertOpen('textPage');
      return document.text_page(page).map(mapTextChar);
    },
    close() {
      // Exactly once: `free()` releases the PDFium document and its byte
      // buffer through the facade's drop path. Extra closes are ignored.
      if (closed) {
        return;
      }
      closed = true;
      document.free();
    },
  };
}

/**
 * Builds a `PdfRenderer` over the `pdfium-wasm` facade. The engine module
 * loads lazily on the first `open()` and the load is memoized per renderer,
 * so several documents share one download; a failed load clears the cache
 * so the next open retries instead of staying broken.
 *
 * Facade errors — stable codes like `OpenFailed: …` — propagate as
 * rejections; the viewer maps them to its typed error state, so the
 * adapter adds no wrapping of its own.
 */
export function createPdfiumRenderer(
  options: CreatePdfiumRendererOptions = {},
): PdfRenderer {
  if (options.worker !== false && typeof Worker !== 'undefined') {
    return createWorkerPdfRenderer({workerFactory: options.workerFactory});
  }

  const loadModule = options.loadModule ?? loadPdfiumModule;
  let modulePromise: Promise<PdfiumModule> | null = null;

  const ensureModule = (): Promise<PdfiumModule> => {
    if (modulePromise === null) {
      modulePromise = Promise.resolve(loadModule()).catch(
        (error: unknown) => {
          // Do not memoize the failure: a dropped download is recoverable.
          modulePromise = null;
          throw error;
        },
      );
    }
    return modulePromise;
  };

  return {
    async open(bytes) {
      const module = await ensureModule();
      const data = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
      return createHandle(module.open_document(data));
    },
  };
}
