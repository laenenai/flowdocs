import {
  createContext,
  useContext,
  useEffect,
  type JSX,
  type ReactNode,
} from 'react';
import type {PdfAnnotationsAdapter} from './annotations';
import type {PdfRenderer} from './renderer';
import type {PdfCommentThread} from './types';

/**
 * The PDF engine wiring a host injects through `CollaborativeEditor`'s `pdf`
 * prop (or a standalone `PdfProvider`). Everything is injected: the block
 * cover and the viewer only ever reach a PDF through these values, so a
 * host decides when — and whether — a PDF engine is downloaded, and the
 * document bytes stay behind the host's asset gateway.
 */
export type PdfProviderValue = {
  /**
   * Engine used to open documents. Injected so the package never imports
   * one; `createPdfiumRenderer()` is the lazy default a host may pass.
   */
  renderer: PdfRenderer;
  /**
   * Delivers one asset's decrypted document bytes. Same shape as
   * `AssetsConfig.pdf.loadBytes`, so a host can pass that hook straight
   * through. Keep the value object stable (module scope or `useMemo`):
   * a new identity re-renders every PDF block cover.
   */
  loadBytes: (
    assetId: string,
    signal?: AbortSignal,
  ) => Promise<ArrayBuffer | Blob>;
  /**
   * Annotation backend for the viewer's annotation tools. Carried for the
   * later annotation milestone; nothing calls it yet.
   */
  annotations?: PdfAnnotationsAdapter;
  /** Comment threads attached to this document's PDF annotations. */
  comments?: PdfCommentThread[];
  /** Whether this user may annotate; forwarded to the viewer. */
  canAnnotate?: boolean;
};

const PdfContext = createContext<PdfProviderValue | null>(null);

export type PdfProviderProps = {
  /**
   * The PDF wiring. Omit it (or pass `null`) to keep PDF blocks as inert
   * covers; nothing then ever constructs a renderer.
   */
  value?: PdfProviderValue | null;
  children: ReactNode;
};

/**
 * Makes the host's PDF wiring available to PDF block decorators. The
 * provider is deliberately permissive like `AssetsProvider`: a missing value
 * is a supported state, so a document containing PDF blocks still opens —
 * the blocks degrade to inert covers instead of breaking the editor, which
 * keeps the zero-configuration behaviour unchanged.
 */
export function PdfProvider({value, children}: PdfProviderProps): JSX.Element {
  // Covers rendered through a provider are cached by asset id; they must
  // never outlive the wiring (and byte access) that produced them, so the
  // cache is dropped — and in-flight renders aborted — whenever this value
  // goes away or changes.
  useEffect(() => clearRenderedPdfThumbnails, [value]);
  return (
    <PdfContext.Provider value={value ?? null}>{children}</PdfContext.Provider>
  );
}

/**
 * Returns the host's PDF wiring, or `null` when none was supplied. Never
 * throws, so PDF blocks can degrade to inert covers instead of breaking the
 * document.
 */
export function usePdf(): PdfProviderValue | null {
  return useContext(PdfContext);
}

/**
 * Longest page edge a renderer-produced block cover fits, in CSS pixels.
 * Covers are deliberately tiny: the M0 benchmark measured one 4000×3000 page
 * at 144 DPI as a ~48 MB device buffer, so a block cover must never render
 * at full page resolution — and must release the document handle and bitmap
 * as soon as the encoded image exists.
 */
export const PDF_THUMBNAIL_MAX_EDGE = 320;

/** Cached page-1 covers, keyed by `<assetId>\u0000<thumbnailVersion>`. */
const renderedThumbnails = new Map<string, Promise<Blob>>();

/** Fetch controllers for in-flight cover renders. */
const activeThumbnailRenders = new Set<AbortController>();

function thumbnailCacheKey(assetId: string, thumbnailVersion: number): string {
  return `${assetId}\u0000${thumbnailVersion}`;
}

/**
 * Drops every cached cover and aborts the in-flight renders. Called when the
 * provider's value goes away, so a cover never outlives the engine wiring
 * (and the byte access) that produced it.
 */
function clearRenderedPdfThumbnails(): void {
  renderedThumbnails.clear();
  for (const controller of activeThumbnailRenders) {
    controller.abort();
  }
  activeThumbnailRenders.clear();
}

/** True when the tile is an `ImageBitmap` — the one cover input with a release. */
function isImageBitmap(tile: ImageBitmap | ImageData): tile is ImageBitmap {
  return typeof (tile as ImageBitmap).close === 'function';
}

/** Scale that fits the page's longest edge into the cover budget. */
function thumbnailScale(widthPt: number, heightPt: number): number {
  const longest = Math.max(widthPt, heightPt);
  if (!Number.isFinite(longest) || longest <= 0) {
    throw new Error('The PDF page has no usable geometry for a cover.');
  }
  // Never upscale: a cover only needs to be recognizable, and the small
  // scale is what keeps the device buffer kilobytes instead of megabytes.
  return Math.min(PDF_THUMBNAIL_MAX_EDGE / longest, 1);
}

/** Draws one rendered tile into a PNG blob, releasing the device buffer. */
async function tileToPngBlob(tile: ImageBitmap | ImageData): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = tile.width;
  canvas.height = tile.height;
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('A 2D canvas is required to encode the PDF cover.');
  }
  if (isImageBitmap(tile)) {
    context.drawImage(tile, 0, 0);
  } else {
    context.putImageData(tile, 0, 0);
  }
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/png');
  });
  // Release the device buffer right away: the encoded blob is the only
  // thing the cover keeps, never a full-page bitmap.
  canvas.width = 0;
  canvas.height = 0;
  if (blob === null) {
    throw new Error('The PDF cover could not be encoded.');
  }
  return blob;
}

/** Renders page 1 once through the injected renderer, releasing the engine. */
async function renderPageOneThumbnail(
  value: PdfProviderValue,
  assetId: string,
): Promise<Blob> {
  const controller = new AbortController();
  activeThumbnailRenders.add(controller);
  try {
    const bytes = await value.loadBytes(assetId, controller.signal);
    const buffer = bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
    const handle = await value.renderer.open(buffer);
    let tile: ImageBitmap | ImageData | null = null;
    try {
      const info = await handle.pageInfo(0);
      const scale = thumbnailScale(info.widthPt, info.heightPt);
      tile = await handle.renderTile(
        0,
        {x: 0, y: 0, w: info.widthPt, h: info.heightPt},
        scale,
        info.rotation,
      );
      return await tileToPngBlob(tile);
    } finally {
      // Release the engine resources before the caller sees the blob: the
      // document handle exactly once, and any bitmap the engine produced.
      if (tile !== null && isImageBitmap(tile)) {
        tile.close();
      }
      handle.close();
    }
  } finally {
    activeThumbnailRenders.delete(controller);
  }
}

/**
 * Page-1 cover through the injected renderer, cached by asset id (and
 * thumbnail revision) so sibling blocks of one document — and re-mounts —
 * render the page exactly once. The render is never aborted by a single
 * block unmounting, because the shared result would break the other
 * consumers; it is aborted when the provider goes away. Failures are not
 * cached: the next block retries.
 */
export function loadRenderedPdfThumbnail(
  value: PdfProviderValue,
  assetId: string,
  thumbnailVersion: number,
): Promise<Blob> {
  const key = thumbnailCacheKey(assetId, thumbnailVersion);
  const cached = renderedThumbnails.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const promise = renderPageOneThumbnail(value, assetId).catch(
    (error: unknown) => {
      renderedThumbnails.delete(key);
      throw error;
    },
  );
  renderedThumbnails.set(key, promise);
  return promise;
}
