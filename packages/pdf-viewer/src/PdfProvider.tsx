import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import type {PdfAnnotationsAdapter} from './annotations';
import type {PdfRenderer} from './renderer';
import type {PdfCommentThread, PdfCreateThreadInput} from './types';

/**
 * The PDF engine wiring a host injects through `CollaborativeEditor`'s `pdf`
 * prop (or a standalone `PdfProvider`). Everything is injected: the block
 * cover and the viewer only ever reach a PDF through these values, so a
 * host decides when — and whether — a PDF engine is downloaded, and the
 * document bytes stay behind the host's asset gateway.
 */
export type PdfProviderValue = {
  /**
   * Host kill switch for PDF thumbnails and viewers. Defaults to true for
   * library consumers because the host is the policy point. False renders the
   * file-icon fallback, retires this provider's thumbnail scope, and exposes
   * no viewer open control.
   */
  pdfEnabled?: boolean;
  /**
   * Engine used to open documents. Injected so the package never imports
   * one; `createPdfiumRenderer()` is the lazy default a host may pass.
   */
  renderer: PdfRenderer;
  /**
   * Delivers one asset's decrypted document bytes. Same shape as
   * `AssetsConfig.pdf.loadBytes`, so a host can pass that hook straight
   * through. Re-creating the surrounding value object is harmless: only a
   * new `renderer` or `loadBytes` identity retires this provider's cached
   * covers.
   */
  loadBytes: (
    assetId: string,
    signal?: AbortSignal,
  ) => Promise<ArrayBuffer | Blob>;
  /**
   * Optional host-owned annotation backend forwarded to the viewer. FlowDoc
   * hosts can use `createHttpPdfAnnotationsAdapter`; other backends implement
   * the same adapter contract.
   */
  annotations?: PdfAnnotationsAdapter;
  /** Comment threads attached to this document's PDF annotations. */
  comments?: PdfCommentThread[];
  onCreateThread?: (
    input: PdfCreateThreadInput,
  ) => Promise<PdfCommentThread>;
  onReplyThread?: (threadId: string, body: string) => Promise<unknown>;
  onResolveThread?: (threadId: string, resolved: boolean) => Promise<unknown>;
  onDeleteThread?: (threadId: string) => Promise<unknown>;
  onOpenThread?: (threadId: string) => void;
  /** Whether this user may annotate; forwarded to the viewer. */
  canAnnotate?: boolean;
};

/**
 * Thumbnail services bound to one provider instance's renderer and byte
 * loader. Exported through `flowdoc-pdf/provider` for FlowDoc's block,
 * while `PdfProvider`/`usePdf` remain the public viewer wiring.
 */
export type PdfThumbnailScope = {
  /**
   * Page-1 thumbnail for one asset, rendered once through the injected
   * renderer and cached per provider.
   */
  load(assetId: string, thumbnailVersion: number): Promise<Blob>;
  /**
   * Drops this provider's cached thumbnails and aborts its in-flight
   * renders. Never touches another provider's scope.
   */
  dispose(): void;
};

const PdfContext = createContext<PdfProviderValue | null>(null);
const PdfThumbnailScopeContext = createContext<PdfThumbnailScope | null>(null);

export type PdfProviderProps = {
  /**
   * The PDF wiring. Omit it (or pass `null`) to keep PDF blocks as inert
   * covers; nothing then ever constructs a renderer.
   */
  value?: PdfProviderValue | null;
  children: ReactNode;
};

/**
 * Makes the host's PDF wiring available to PDF block decorators, together
 * with the per-instance thumbnail scope. The provider is deliberately
 * permissive like `AssetsProvider`: a missing value is a supported state,
 * so a document containing PDF blocks still opens — the blocks degrade to
 * inert covers instead of breaking the editor, which keeps the
 * zero-configuration behaviour unchanged.
 */
export function PdfProvider({value, children}: PdfProviderProps): JSX.Element {
  const pdf = value ?? null;
  // The thumbnail cache lives inside this provider instance, keyed on the
  // fields that decide the rendered bytes: two co-mounted providers never
  // share entries (different accounts, tenants, watermarks), while a host
  // re-creating the value object around the same renderer and loader keeps
  // them.
  const thumbnailRenderer = pdf?.renderer;
  const thumbnailLoadBytes = pdf?.loadBytes;
  const pdfEnabled = pdf?.pdfEnabled !== false;
  const scope = useMemo(
    () =>
      pdfEnabled && thumbnailRenderer !== undefined && thumbnailLoadBytes !== undefined
        ? createThumbnailScope({
            loadBytes: thumbnailLoadBytes,
            renderer: thumbnailRenderer,
          })
        : null,
    [pdfEnabled, thumbnailLoadBytes, thumbnailRenderer],
  );
  // Teardown is scoped to this provider only: unmounting or rewiring it
  // clears its own cache and aborts its own in-flight renders, never
  // another provider's.
  useEffect(() => () => scope?.dispose(), [scope]);
  return (
    <PdfThumbnailScopeContext.Provider value={scope}>
      <PdfContext.Provider value={pdf}>{children}</PdfContext.Provider>
    </PdfThumbnailScopeContext.Provider>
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
 * Returns the thumbnail services of the nearest provider instance — its
 * bounded, provider-scoped cache and its abortable renders. `null` when
 * `usePdf()` is `null` or the host has set `pdfEnabled: false`; the two
 * contexts are always provided together. Exported through
 * `flowdoc-pdf/provider` for FlowDoc's block, while `PdfProvider`/`usePdf`
 * remain the public viewer wiring.
 */
export function usePdfThumbnailScope(): PdfThumbnailScope | null {
  return useContext(PdfThumbnailScopeContext);
}

/**
 * Longest page edge a renderer-produced block cover fits, in CSS pixels.
 * Covers are deliberately tiny: the M0 benchmark measured one 4000×3000 page
 * at 144 DPI as a ~48 MB device buffer, so a block cover must never render
 * at full page resolution — and must release the document handle and bitmap
 * as soon as the encoded image exists.
 */
export const PDF_THUMBNAIL_MAX_EDGE = 320;

/**
 * Maximum thumbnails cached per provider. Entries are small PNG covers —
 * each fits inside {@link PDF_THUMBNAIL_MAX_EDGE} — so this bound keeps the
 * worst case to a few megabytes while still covering a document's worth of
 * blocks and their revisions. The cache is least-recently-used: hits refresh
 * recency and inserts beyond the cap evict the stalest entry.
 */
export const PDF_THUMBNAIL_CACHE_MAX_ENTRIES = 64;

/** Abort marker for renders cancelled by provider teardown; never surfaces. */
function thumbnailAbortError(): Error {
  const error = new Error('The PDF thumbnail render was cancelled.');
  error.name = 'AbortError';
  return error;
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

/**
 * Renders page 1 once through the injected renderer, releasing the engine
 * resources before the caller sees the blob. The scope's teardown aborts
 * the signal at any point, so every await is followed by an aborted check:
 * a render that teardown caught must die before it wakes the engine — and
 * never render a tile nobody will see — while still releasing any handle
 * that was already opened (the `finally` blocks below).
 */
async function renderPageOneThumbnail(
  value: Pick<PdfProviderValue, 'loadBytes' | 'renderer'>,
  assetId: string,
  active: Set<AbortController>,
): Promise<Blob> {
  const controller = new AbortController();
  active.add(controller);
  const {signal} = controller;
  try {
    const bytes = await value.loadBytes(assetId, signal);
    if (signal.aborted) {
      throw thumbnailAbortError();
    }
    const buffer = bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
    if (signal.aborted) {
      throw thumbnailAbortError();
    }
    const handle = await value.renderer.open(buffer);
    let tile: ImageBitmap | ImageData | null = null;
    try {
      if (signal.aborted) {
        throw thumbnailAbortError();
      }
      const info = await handle.pageInfo(0);
      if (signal.aborted) {
        throw thumbnailAbortError();
      }
      const scale = thumbnailScale(info.widthPt, info.heightPt);
      tile = await handle.renderTile(
        0,
        {x: 0, y: 0, w: info.widthPt, h: info.heightPt},
        scale,
        info.rotation,
      );
      if (signal.aborted) {
        throw thumbnailAbortError();
      }
      const blob = await tileToPngBlob(tile);
      if (signal.aborted) {
        throw thumbnailAbortError();
      }
      return blob;
    } finally {
      // Release the engine resources even on the abort paths: the
      // document handle exactly once, and any bitmap the engine produced.
      if (tile !== null && isImageBitmap(tile)) {
        tile.close();
      }
      handle.close();
    }
  } finally {
    active.delete(controller);
  }
}

/**
 * The thumbnail scope of one provider instance: a least-recently-used cache
 * of encoded covers keyed by `<assetId>\u0000<thumbnailVersion>`, plus the
 * abort controllers of its in-flight renders. Two scopes never see each
 * other's entries, and `dispose` clears only this cache and aborts only
 * these renders.
 */
function createThumbnailScope(
  value: Pick<PdfProviderValue, 'loadBytes' | 'renderer'>,
): PdfThumbnailScope {
  /**
   * Finished-or-pending covers in LRU order (Map iteration order): a hit
   * re-inserts to refresh recency, and inserts beyond the cap evict the
   * least recently used entry.
   */
  const cache = new Map<string, Promise<Blob>>();
  const active = new Set<AbortController>();

  function load(assetId: string, thumbnailVersion: number): Promise<Blob> {
    const key = `${assetId}\u0000${thumbnailVersion}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const promise = renderPageOneThumbnail(value, assetId, active).catch(
      (error: unknown) => {
        // Failures are never memoized: the next block retries.
        cache.delete(key);
        throw error;
      },
    );
    cache.set(key, promise);
    if (cache.size > PDF_THUMBNAIL_CACHE_MAX_ENTRIES) {
      const leastRecentlyUsed = cache.keys().next();
      if (!leastRecentlyUsed.done) {
        cache.delete(leastRecentlyUsed.value);
      }
    }
    return promise;
  }

  return {
    load,
    dispose() {
      cache.clear();
      for (const controller of active) {
        controller.abort();
      }
      active.clear();
    },
  };
}
