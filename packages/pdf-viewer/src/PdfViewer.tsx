import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {createPortal} from 'react-dom';
import type {
  PdfAnnotation,
  PdfAnnotationKind,
  PdfAnnotationsAdapter,
} from './annotations';
import type {PdfDocumentHandle} from './renderer';
import {
  PdfAnnotationLayer,
  PdfAnnotationViewerError,
  type PdfAnnotationOperation,
} from './viewer/annotationLayer';
import {Camera, type CameraState} from './viewer/camera';
import {applyFindHighlights, findMatches} from './viewer/find';
import {
  buildSelectionQuads,
  pdfRectToViewport,
  viewportRectToPdf,
} from './viewer/selection';
import {
  pdfThreadAnchorRect,
  pdfThreadNumbers,
  pdfThreadsForAnnotation,
  pdfThreadsForAsset,
  unresolvedPdfThreadCount,
} from './pdfThreads';
import {
  buildTextSpans,
  logicalTextChars,
  readSelectionRange,
  renderTextSpans,
} from './viewer/textLayer';
import {
  fullPageClip,
  selectPageTopology,
  TileScheduler,
  type PageTopology,
  type PdfTileBuffer,
} from './viewer/tileScheduler';
import {
  PdfViewerError,
  type PdfCommentThread,
  type PdfCreateThreadInput,
  type PdfPageInfo,
  type PdfTextChar,
  type PdfTextSelection,
  type PdfViewerErrorCode,
  type PdfViewerProps,
} from './types';

const PAGE_GAP = 16;
const PDF_PIN_SIZE = 12;
const DEFAULT_VIEWPORT = {width: 800, height: 600};
const TEXT_EXTRACTION_CONCURRENCY = 4;
const LAYER_STYLE = {position: 'absolute', inset: 0} as const;
// PDFium emits U+FFFD when a font's ToUnicode map has no Unicode entry for a
// glyph. The page still renders, but the text is not trustworthy enough to
// persist as a quote without the reader confirming it.
const UNREADABLE_GLYPH = '\ufffd';
const TEXT_FIND_STYLES = `
.lce-pdf-text-layer span::selection { background: rgba(50, 120, 220, 0.35); }
::highlight(flowdoc-pdf-find) { background-color: rgba(255, 213, 79, 0.45); }
::highlight(flowdoc-pdf-find-current) { background-color: rgba(255, 152, 0, 0.65); }
`;

/** Device pixels per CSS pixel, bounded so a 3x/4x panel cannot blow memory. */
function pixelRatio(): number {
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio;
  return Number.isFinite(ratio) && ratio > 0 ? Math.min(ratio, 3) : 1;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

type PdfViewerState =
  | {status: 'loading'}
  | {status: 'empty'}
  | {status: 'open'; pageCount: number; pages: PdfPageInfo[]}
  | {status: 'error'; error: PdfViewerError};

type RenderRequest = {
  generation: number;
  pages: number[];
  camera: CameraState;
};

type PageMeasurements = {512: number[]; 256: number[]};
type TextAnnotationKind = Extract<
  PdfAnnotationKind,
  'highlight' | 'underline' | 'strikeout'
>;
type CreateAnnotationInput = Parameters<PdfAnnotationsAdapter['create']>[0];

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function focusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((element) => element.getAttribute('aria-hidden') !== 'true');
}

const ERROR_HEADLINES: Record<PdfViewerErrorCode, string> = {
  'no-renderer': 'A PDF renderer is required to display this document.',
  load: 'The PDF failed to load.',
  open: 'The PDF failed to open.',
};

/** Wraps unexpected failures in a typed error, keeping the cause. */
function toViewerError(code: 'load' | 'open', error: unknown): PdfViewerError {
  if (error instanceof PdfViewerError) {
    return error;
  }
  const fallback =
    code === 'load'
      ? 'Could not load the document bytes.'
      : 'Could not open the document.';
  const message =
    error instanceof Error && error.message ? error.message : fallback;
  return new PdfViewerError(code, message, {cause: error});
}

function pageOffsets(pages: PdfPageInfo[]): number[] {
  let offset = 0;
  return pages.map((page) => {
    const current = offset;
    offset += page.heightPt + PAGE_GAP;
    return current;
  });
}

function visiblePages(
  pages: PdfPageInfo[],
  offsets: number[],
  camera: CameraState,
  buffer = 0,
): number[] {
  const top = -camera.y / camera.scale - buffer;
  const bottom = top + camera.viewportHeight / camera.scale + buffer * 2;
  const visible: number[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    const pageTop = offsets[index] ?? 0;
    const pageBottom = pageTop + (pages[index]?.heightPt ?? 0);
    if (pageBottom > top && pageTop < bottom) visible.push(index);
  }
  return visible;
}

/**
 * The page that owns the most of the viewport. Scroll position is the source
 * of truth for "current page", not the last toolbar jump; otherwise a pin
 * placed after scrolling belongs to a page React still thinks is off-screen.
 */
function pageAtViewport(
  pages: PdfPageInfo[],
  offsets: number[],
  camera: CameraState,
): number | null {
  const top = -camera.y / camera.scale;
  const bottom = top + camera.viewportHeight / camera.scale;
  let best: number | null = null;
  let bestOverlap = 0;
  for (let index = 0; index < pages.length; index += 1) {
    const pageTop = offsets[index] ?? 0;
    const pageBottom = pageTop + (pages[index]?.heightPt ?? 0);
    const overlap = Math.min(bottom, pageBottom) - Math.max(top, pageTop);
    if (overlap > bestOverlap) {
      best = index;
      bestOverlap = overlap;
    }
  }
  return best;
}

function commentSummary(thread: PdfCommentThread): string {
  const text =
    thread.body.trim() !== ''
      ? thread.body
      : thread.quote.trim() !== ''
        ? thread.quote
        : 'No comment text';
  return text.replace(/\s+/g, ' ').trim();
}

function p95(values: number[] | undefined): number | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
}

function topologyKey(topology: PageTopology): string {
  return topology.kind === 'tiles'
    ? `${topology.kind}:${topology.tileSize}`
    : topology.kind;
}

function bufferSize(buffer: PdfTileBuffer): {width: number; height: number} {
  return {width: buffer.width, height: buffer.height};
}

function hasUnreadableGlyphs(text: string): boolean {
  return text.includes(UNREADABLE_GLYPH);
}

function selectedText(
  chars: PdfTextChar[],
  selection: PdfTextSelection,
): string {
  const start = Math.max(0, Math.trunc(Math.min(selection.start, selection.end)));
  const end = Math.min(
    chars.length,
    Math.trunc(Math.max(selection.start, selection.end)),
  );
  return chars
    .slice(start, Math.max(start, end))
    .map((char) => String.fromCodePoint(char.unicode))
    .join('')
    .trim();
}

function closeBuffer(buffer: PdfTileBuffer): void {
  if ('close' in buffer) buffer.close();
}

function paintBuffer(
  canvas: HTMLCanvasElement,
  buffer: PdfTileBuffer,
  source?: {x: number; y: number; w: number; h: number},
): void {
  let image: CanvasImageSource;
  if (typeof ImageBitmap !== 'undefined' && buffer instanceof ImageBitmap) {
    image = buffer;
  } else if (
    typeof ImageData !== 'undefined' &&
    buffer instanceof ImageData
  ) {
    const scratch = canvas.ownerDocument.createElement('canvas');
    scratch.width = buffer.width;
    scratch.height = buffer.height;
    scratch.getContext('2d')?.putImageData(buffer, 0, 0);
    image = scratch;
  } else {
    // Test doubles need only geometry and lifecycle, not a browser rasterizer.
    return;
  }
  const context = canvas.getContext('2d');
  if (context === null) return;
  if (source === undefined) {
    context.drawImage(image, 0, 0);
  } else {
    context.drawImage(
      image,
      source.x,
      source.y,
      source.w,
      source.h,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  }
}

function makeCanvas(
  layer: HTMLElement,
  buffer: PdfTileBuffer,
  css: {left: number; top: number; width: number; height: number},
): HTMLCanvasElement {
  const canvas = layer.ownerDocument.createElement('canvas');
  const size = bufferSize(buffer);
  canvas.width = size.width;
  canvas.height = size.height;
  canvas.style.position = 'absolute';
  canvas.style.left = `${css.left}px`;
  canvas.style.top = `${css.top}px`;
  canvas.style.width = `${css.width}px`;
  canvas.style.height = `${css.height}px`;
  return canvas;
}

/**
 * Modal multi-page PDF viewer. Rendering stays behind the injected engine
 * contract; pointer interaction updates only Camera's compositor transform,
 * while a settle publishes one visible-page render request to React.
 */
export function PdfViewer({
  source,
  loadBytes,
  renderer,
  initialPage,
  onClose,
  onPageChange,
  onError,
  onSelectionChange,
  annotations,
  canAnnotate = false,
  threads = [],
  onCreateThread,
  onReplyThread,
  onResolveThread,
  onDeleteThread,
  onOpenThread,
}: PdfViewerProps): JSX.Element {
  const [state, setState] = useState<PdfViewerState>({status: 'loading'});
  const [page, setPage] = useState(() => {
    const initial = initialPage ?? 1;
    return Number.isFinite(initial) && initial >= 1 ? Math.floor(initial) : 1;
  });
  const [renderRequest, setRenderRequest] = useState<RenderRequest | null>(
    null,
  );
  // Page containers are mounted with a viewport of slack so a page exists
  // before it enters view; tiles still render only for the exact viewport.
  const [mountedPages, setMountedPages] = useState<number[]>([]);
  const [textPages, setTextPages] = useState<PdfTextChar[][]>([]);
  const [annotationItems, setAnnotationItems] = useState<PdfAnnotation[]>([]);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(
    null,
  );
  const [selection, setSelection] = useState<PdfTextSelection | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [activeFindMatch, setActiveFindMatch] = useState(0);
  // Mirror of the camera scale for the toolbar percentage only; the camera
  // itself stays outside React so panning never re-renders the page.
  const [zoom, setZoom] = useState(1);
  // Pin placement mode: the reader clicks the page where the pin belongs.
  const [placingPin, setPlacingPin] = useState(false);
  const placingPinRef = useRef(false);
  const setPinPlacement = useCallback((value: boolean) => {
    placingPinRef.current = value;
    setPlacingPin(value);
  }, []);
  const [pendingThreadCreate, setPendingThreadCreate] = useState<{
    input: PdfCreateThreadInput;
    message: string;
  } | null>(null);
  const [threadMutationError, setThreadMutationError] = useState<string | null>(
    null,
  );
  const [replyBodies, setReplyBodies] = useState<Record<string, string>>({});
  const [pinComment, setPinComment] = useState('');
  const [pendingMark, setPendingMark] = useState<CreateAnnotationInput | null>(
    null,
  );
  const [pendingQuote, setPendingQuote] = useState('');
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [sheetCollapsed, setSheetCollapsed] = useState(true);
  const [hideResolved, setHideResolved] = useState(false);
  const [pinDrag, setPinDrag] = useState<{
    id: string;
    page: number;
    left: number;
    top: number;
  } | null>(null);
  const pinDragRef = useRef<{
    pointerId: number;
    id: string;
    page: number;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
    left: number;
    top: number;
    moved: boolean;
  } | null>(null);
  const handleRef = useRef<PdfDocumentHandle | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const cameraRef = useRef<Camera | null>(null);
  const fitPageRef = useRef<((pageIndex: number) => void) | null>(null);
  // Once the reader zooms by hand, a resize must not yank the view back to fit.
  const userZoomedRef = useRef(false);
  const schedulerRef = useRef<TileScheduler | null>(null);
  if (schedulerRef.current === null) schedulerRef.current = new TileScheduler();
  const pageRef = useRef(page);
  const offsetsRef = useRef<number[]>([]);
  const worldWidthRef = useRef(0);
  const retainedPagesRef = useRef<number[]>([]);
  const canvasLayersRef = useRef(new Map<number, HTMLDivElement>());
  const textLayersRef = useRef(new Map<number, HTMLDivElement>());
  const generationRef = useRef(0);
  const measurementsRef = useRef(new Map<number, PageMeasurements>());
  const topologiesRef = useRef(new Map<number, string>());
  const fullPageScalesRef = useRef(new Map<number, number>());
  const dragRef = useRef<{
    id: number;
    x: number;
    y: number;
    startX: number;
    startY: number;
    moved: boolean;
  } | null>(null);
  const selectionRef = useRef<PdfTextSelection | null>(null);
  const annotationRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const onErrorRef = useRef(onError);
  const onPageChangeRef = useRef(onPageChange);
  const canCreate = canAnnotate && annotations !== undefined;

  useEffect(() => {
    onErrorRef.current = onError;
    onPageChangeRef.current = onPageChange;
  }, [onError, onPageChange]);

  useEffect(() => {
    setAnnotationItems([]);
    setActiveAnnotationId(null);
    setPendingThreadCreate(null);
    setThreadMutationError(null);
    setReplyBodies({});
    if (annotations === undefined) {
      annotationRefreshRef.current = null;
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    let revision = 0;
    const reportError = (error: unknown) => {
      if (!cancelled && !controller.signal.aborted) {
        onErrorRef.current?.(new PdfAnnotationViewerError('list', error));
      }
    };
    const refresh = async (): Promise<void> => {
      if (cancelled || controller.signal.aborted) return;
      const currentRevision = ++revision;
      try {
        const items = await annotations.list(source.assetId, controller.signal);
        if (
          !cancelled &&
          !controller.signal.aborted &&
          currentRevision === revision
        ) {
          setAnnotationItems(items);
        }
      } catch (error) {
        if (currentRevision === revision) reportError(error);
      }
    };
    annotationRefreshRef.current = refresh;
    void refresh();

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = annotations.subscribe?.(
        source.assetId,
        () => void refresh(),
        controller.signal,
      );
    } catch (error) {
      reportError(error);
    }
    return () => {
      cancelled = true;
      controller.abort();
      unsubscribe?.();
      if (annotationRefreshRef.current === refresh) {
        annotationRefreshRef.current = null;
      }
    };
  }, [annotations, source.assetId]);

  useEffect(() => {
    if (renderer === undefined) {
      const error = new PdfViewerError(
        'no-renderer',
        'No PDF renderer was provided; pass one through the renderer prop.',
      );
      setState({status: 'error', error});
      onErrorRef.current?.(error);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    let stage: 'load' | 'open' = 'load';
    setState({status: 'loading'});
    setRenderRequest(null);
    setTextPages([]);
    selectionRef.current = null;
    setSelection(null);
    setFindQuery('');
    setActiveFindMatch(0);

    void (async () => {
      let opened: PdfDocumentHandle | null = null;
      try {
        const bytes = await loadBytes(controller.signal);
        const buffer =
          bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
        if (cancelled || controller.signal.aborted) return;
        stage = 'open';
        opened = await renderer.open(buffer);
        if (cancelled) {
          opened.close();
          opened = null;
          return;
        }
        const count = opened.pageCount();
        if (!Number.isFinite(count) || count < 1) {
          opened.close();
          opened = null;
          setState({status: 'empty'});
          return;
        }
        const pages = await Promise.all(
          Array.from({length: count}, (_, index) => opened!.pageInfo(index)),
        );
        if (cancelled) {
          opened.close();
          opened = null;
          return;
        }
        handleRef.current = opened;
        opened = null;
        const nextPage = Math.min(pageRef.current, count);
        pageRef.current = nextPage;
        setPage(nextPage);
        setState({status: 'open', pageCount: count, pages});
      } catch (error) {
        if (opened !== null) {
          opened.close();
          opened = null;
        }
        if (cancelled || controller.signal.aborted) return;
        const viewerError = toViewerError(stage, error);
        setState({status: 'error', error: viewerError});
        onErrorRef.current?.(viewerError);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      generationRef.current += 1;
      handleRef.current?.close();
      handleRef.current = null;
      schedulerRef.current?.clear();
    };
  }, [renderer, loadBytes, source.assetId]);

  const pages = state.status === 'open' ? state.pages : null;
  const pageCount = state.status === 'open' ? state.pageCount : null;
  const pageTexts = useMemo(
    () =>
      textPages.map((chars) =>
        chars.map((char) => String.fromCodePoint(char.unicode)).join(''),
      ),
    [textPages],
  );
  const findResults = useMemo(
    () => findMatches(pageTexts, findQuery),
    [pageTexts, findQuery],
  );
  const currentFindMatch =
    findResults.length === 0
      ? 0
      : Math.min(activeFindMatch, findResults.length - 1);
  const assetThreads = useMemo(
    () => pdfThreadsForAsset(threads, source.assetId),
    [source.assetId, threads],
  );
  const threadNumbers = useMemo(
    () => pdfThreadNumbers(assetThreads),
    [assetThreads],
  );
  // Document order, with open comments first within each page so a review
  // pass does not bury actionable threads under resolved ones.
  const listedThreads = useMemo(() => {
    // The selected thread is rendered in full above the list; keeping its row
    // would duplicate the same text and hide the list's purpose (everything
    // else in the document).
    const listed = assetThreads.filter(
      (thread) =>
        thread.anchor.annotationId !== activeAnnotationId &&
        (!hideResolved || !thread.resolved),
    );
    return [...listed].sort(
      (left, right) =>
        left.anchor.page - right.anchor.page ||
        Number(left.resolved) - Number(right.resolved) ||
        left.createdAt.localeCompare(right.createdAt),
    );
  }, [activeAnnotationId, assetThreads, hideResolved]);
  const listedThreadGroups = useMemo(() => {
    const groups: Array<{page: number; threads: PdfCommentThread[]}> = [];
    for (const thread of listedThreads) {
      const last = groups[groups.length - 1];
      if (last !== undefined && last.page === thread.anchor.page) {
        last.threads.push(thread);
      } else {
        groups.push({page: thread.anchor.page, threads: [thread]});
      }
    }
    return groups;
  }, [listedThreads]);

  useEffect(() => {
    const handle = handleRef.current;
    if (pages === null || handle === null) return;
    let cancelled = false;
    const currentPage = Math.max(
      0,
      Math.min(pageRef.current - 1, pages.length - 1),
    );
    const order = [
      currentPage,
      ...pages.map((_, pageIndex) => pageIndex).filter((i) => i !== currentPage),
    ];
    let cursor = 0;
    const extractNext = async (): Promise<void> => {
      while (!cancelled && cursor < order.length) {
        const pageIndex = order[cursor];
        cursor += 1;
        if (pageIndex === undefined) return;
        let extracted: PdfTextChar[];
        try {
          extracted = logicalTextChars(await handle.textPage(pageIndex));
        } catch {
          extracted = [];
        }
        if (cancelled || handleRef.current !== handle) return;
        setTextPages((previous) => {
          const next =
            previous.length === pages.length
              ? [...previous]
              : pages.map((): PdfTextChar[] => []);
          next[pageIndex] = extracted;
          return next;
        });
      }
    };
    const workers = Math.min(TEXT_EXTRACTION_CONCURRENCY, pages.length);
    for (let index = 0; index < workers; index += 1) void extractNext();
    return () => {
      cancelled = true;
    };
  }, [pages]);

  // The camera lives outside React. Only its settled position requests tiles.
  useEffect(() => {
    if (pages === null) return;
    const stage = stageRef.current;
    const world = worldRef.current;
    if (stage === null || world === null) return;
    const offsets = pageOffsets(pages);
    offsetsRef.current = offsets;
    const worldWidth = Math.max(0, ...pages.map((info) => info.widthPt));
    worldWidthRef.current = worldWidth;
    const lastPage = pages.at(-1);
    const worldHeight =
      (offsets.at(-1) ?? 0) + (lastPage?.heightPt ?? 0);
    const scheduler = schedulerRef.current!;
    let lastFrameAt = 0;
    const requestRender = (cameraState: CameraState) => {
      const currentPage = pageAtViewport(pages, offsets, cameraState);
      if (currentPage !== null && currentPage + 1 !== pageRef.current) {
        pageRef.current = currentPage + 1;
        setPage(currentPage + 1);
        onPageChangeRef.current?.(currentPage + 1);
      }
      const visible = visiblePages(pages, offsets, cameraState);
      // Mount one viewport of slack. A fast wheel or drag then reveals a real
      // page instead of grey until the camera settles.
      const mounted = visiblePages(
        pages,
        offsets,
        cameraState,
        cameraState.viewportHeight / cameraState.scale,
      );
      setMountedPages((previous) =>
        previous.length === mounted.length &&
        previous.every((pageIndex, index) => pageIndex === mounted[index])
          ? previous
          : mounted,
      );
      for (const previous of retainedPagesRef.current) {
        if (!mounted.includes(previous)) {
          scheduler.releasePage(previous);
          fullPageScalesRef.current.delete(previous);
        }
      }
      retainedPagesRef.current = mounted;
      const generation = ++generationRef.current;
      setRenderRequest({generation, pages: visible, camera: cameraState});
    };
    const camera = new Camera(world, {
      onFrame: (cameraState) => {
        // Re-render while the finger/wheel is still moving, at a rate the
        // engine can sustain. The settle below always snaps to the exact view.
        const now = performance.now();
        if (now - lastFrameAt < 90) return;
        lastFrameAt = now;
        requestRender(cameraState);
      },
      onSettle: (cameraState) => {
        lastFrameAt = performance.now();
        setZoom(cameraState.scale);
        requestRender(cameraState);
      },
    });
    camera.setContent(worldWidth, worldHeight);
    cameraRef.current = camera;
    const updateViewport = () => {
      camera.setViewport(
        stage.clientWidth || DEFAULT_VIEWPORT.width,
        stage.clientHeight || DEFAULT_VIEWPORT.height,
      );
      // Opening the comment rail shrinks the stage; keep a fitted view fitted.
      if (!userZoomedRef.current) {
        fitPageRef.current?.(pageRef.current - 1);
      }
    };
    updateViewport();
    const firstPage = Math.max(0, Math.min(pageRef.current - 1, pages.length - 1));
    // Open fitted to the stage width and horizontally centred. At scale 1 a
    // 612pt page occupies 612 CSS px in the top-left corner of a wide panel,
    // which reads as a tiny, broken document.
    const fitPage = (pageIndex: number) => {
      const info = pages[pageIndex];
      if (info === undefined) return;
      const width = stage.clientWidth || DEFAULT_VIEWPORT.width;
      const height = stage.clientHeight || DEFAULT_VIEWPORT.height;
      // "Fit" is fit-width, but the first view contains the whole page so a
      // reader sees the document, not the top 80% of it.
      const scale = Math.max(
        MIN_ZOOM,
        Math.min(2, (width - 72) / info.widthPt, (height - 72) / info.heightPt),
      );
      camera.setTransform(
        scale,
        (width - worldWidthRef.current * scale) / 2,
        Math.max(24, (height - info.heightPt * scale) / 2) -
          (offsets[pageIndex] ?? 0) * scale,
      );
    };
    fitPageRef.current = fitPage;
    // jsdom and hidden hosts report a zero-sized stage; fitting then would
    // divide by the fallback viewport and change geometry tests never laid out.
    if (stage.clientWidth > 0 && stage.clientHeight > 0) {
      fitPage(firstPage);
    } else {
      // Unmeasured (jsdom, hidden host): keep the pre-fit contract of jumping
      // to the initial page without inventing a zoom.
      const targetY = -(offsets[firstPage] ?? 0);
      if (targetY !== 0) camera.pan(0, targetY);
      camera.settle();
    }

    const observer =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(updateViewport);
    observer?.observe(stage);
    if (observer === null) window.addEventListener('resize', updateViewport);
    return () => {
      observer?.disconnect();
      if (observer === null) window.removeEventListener('resize', updateViewport);
      camera.destroy();
      cameraRef.current = null;
      fitPageRef.current = null;
      generationRef.current += 1;
      scheduler.clear();
      canvasLayersRef.current.clear();
      textLayersRef.current.clear();
      retainedPagesRef.current = [];
      fullPageScalesRef.current.clear();
      setMountedPages([]);
    };
  }, [pages]);

  useEffect(() => {
    if (renderRequest === null || pages === null) return;
    const handle = handleRef.current;
    const scheduler = schedulerRef.current;
    if (handle === null || scheduler === null) return;
    const {camera, generation} = renderRequest;
    const current = () =>
      generationRef.current === generation && handleRef.current === handle;
    const hint = (
      source.metadata as (typeof source.metadata & {topology?: PageTopology})
    )?.topology;

    const renderPage = async (pageIndex: number): Promise<void> => {
      const info = pages[pageIndex];
      const layer = canvasLayersRef.current.get(pageIndex);
      if (info === undefined || layer === undefined) return;
      const measurements = measurementsRef.current.get(pageIndex);
      const topology = selectPageTopology({
        tile512P95Ms: p95(measurements?.[512]),
        tile256P95Ms: p95(measurements?.[256]),
        hint,
      });
      const key = topologyKey(topology);
      if (topologiesRef.current.get(pageIndex) !== key) {
        scheduler.releasePage(pageIndex);
        fullPageScalesRef.current.delete(pageIndex);
        layer.replaceChildren();
        topologiesRef.current.set(pageIndex, key);
      }
      // Rasterize at the device pixel ratio so a 2x display gets a 2x bitmap;
      // the level stays a power of two for cache stability while the browser
      // scales it to its exact CSS size.
      const level = Math.round(Math.log2(camera.scale * pixelRatio()));
      const renderScale = 2 ** level;
      const offset = offsetsRef.current[pageIndex] ?? 0;
      const deviceViewport = {
        x: -camera.x,
        y: -camera.y - offset * camera.scale,
        w: camera.viewportWidth,
        h: camera.viewportHeight,
      };

      if (topology.kind === 'full-page-slice') {
        let buffer = scheduler.getFullPage(pageIndex);
        if (
          buffer === undefined ||
          fullPageScalesRef.current.get(pageIndex) !== renderScale
        ) {
          buffer = await handle.renderTile(
            pageIndex,
            fullPageClip(info),
            renderScale,
            info.rotation,
          );
          if (!current()) {
            closeBuffer(buffer);
            return;
          }
          scheduler.setFullPage(pageIndex, buffer);
          fullPageScalesRef.current.set(pageIndex, renderScale);
        }
        if (!current()) return;
        const viewport = {
          x: deviceViewport.x / camera.scale,
          y: deviceViewport.y / camera.scale,
          w: deviceViewport.w / camera.scale,
          h: deviceViewport.h / camera.scale,
        };
        const left = Math.max(0, viewport.x);
        const top = Math.max(0, viewport.y);
        const right = Math.min(info.widthPt, viewport.x + viewport.w);
        const bottom = Math.min(info.heightPt, viewport.y + viewport.h);
        if (right <= left || bottom <= top) {
          layer.replaceChildren();
          return;
        }
        const canvas = makeCanvas(layer, buffer, {
          left,
          top,
          width: right - left,
          height: bottom - top,
        });
        canvas.dataset.pdfSlice = String(pageIndex + 1);
        canvas.width = Math.max(1, Math.ceil((right - left) * renderScale));
        canvas.height = Math.max(1, Math.ceil((bottom - top) * renderScale));
        paintBuffer(canvas, buffer, {
          x: left * renderScale,
          y: top * renderScale,
          w: (right - left) * renderScale,
          h: (bottom - top) * renderScale,
        });
        layer.replaceChildren(canvas);
        return;
      }

      const tileSize = topology.tileSize;
      const viewportTiles = scheduler.visibleTiles(
        info,
        deviceViewport,
        camera.scale,
        pageIndex,
        tileSize,
        pixelRatio(),
      );
      const prioritized = scheduler.prioritize(
        viewportTiles,
        deviceViewport,
        camera.scale,
      );
      const canvases: HTMLCanvasElement[] = [];
      for (const tile of prioritized) {
        let buffer = scheduler.get(tile);
        if (buffer === undefined) {
          buffer = await scheduler.getOrLoad(tile, async () => {
            const started = performance.now();
            const rendered = await handle.renderTile(
              pageIndex,
              tile.clip,
              tile.scale,
              info.rotation,
            );
            const elapsed = performance.now() - started;
            const samples = measurementsRef.current.get(pageIndex) ?? {
              512: [],
              256: [],
            };
            samples[tileSize].push(elapsed);
            measurementsRef.current.set(pageIndex, samples);
            return rendered;
          });
          if (!current()) return;

          // Apply a measurement now, rather than waiting for an unrelated pan
          // or zoom. The generation change invalidates peers; the next request
          // selects the stable 256 or full-page topology without looping.
          const measured = measurementsRef.current.get(pageIndex);
          const nextTopology = selectPageTopology({
            tile512P95Ms: p95(measured?.[512]),
            tile256P95Ms: p95(measured?.[256]),
            hint,
          });
          if (topologyKey(nextTopology) !== key) {
            const nextGeneration = ++generationRef.current;
            setRenderRequest({
              generation: nextGeneration,
              pages: renderRequest.pages,
              camera,
            });
            return;
          }
        }
        const tilePoints = tileSize / 2 ** tile.level;
        const canvas = makeCanvas(layer, buffer, {
          left: tile.col * tilePoints,
          top: tile.row * tilePoints,
          width: tile.clip.w,
          height: tile.clip.h,
        });
        canvas.dataset.pdfTile = `${tile.level}:${tile.row}:${tile.col}`;
        paintBuffer(canvas, buffer);
        canvases.push(canvas);
      }
      if (current()) layer.replaceChildren(...canvases);
    };

    void Promise.all(renderRequest.pages.map(renderPage)).catch(() => {
      // A superseded request can lose its engine handle during document close.
    });
  }, [pages, renderRequest, source.metadata]);

  useEffect(() => {
    if (pages === null) return;
    for (const [pageIndex, layer] of textLayersRef.current) {
      const info = pages[pageIndex];
      if (info === undefined) continue;
      // Camera zoom/pan is inherited from the canvas through the same world
      // element; only PDF-point to CSS-point conversion happens here.
      const spans = buildTextSpans(textPages[pageIndex] ?? [], {
        ...info,
        scale: 1,
      });
      renderTextSpans(layer, spans);
    }
  }, [pages, renderRequest, textPages]);

  useEffect(() => {
    applyFindHighlights(
      textLayersRef.current,
      findResults,
      currentFindMatch,
    );
  }, [currentFindMatch, findResults, renderRequest, textPages]);

  useEffect(
    () => () => {
      applyFindHighlights(new Map(), [], 0);
    },
    [],
  );

  useEffect(() => {
    const stage = stageRef.current;
    if (
      pages === null ||
      stage === null ||
      (onSelectionChange === undefined && !canCreate)
    ) {
      return;
    }
    let previousKey: string | undefined;
    const publishSelection = () => {
      const nextSelection = readSelectionRange(stage);
      const key =
        nextSelection === null
          ? 'null'
          : `${nextSelection.page}:${nextSelection.start}:${nextSelection.end}`;
      if (key === previousKey) return;
      previousKey = key;
      selectionRef.current = nextSelection;
      setSelection(nextSelection);
      onSelectionChange?.(nextSelection);
    };
    document.addEventListener('selectionchange', publishSelection);
    stage.addEventListener('mouseup', publishSelection);
    stage.addEventListener('keyup', publishSelection);
    return () => {
      document.removeEventListener('selectionchange', publishSelection);
      stage.removeEventListener('mouseup', publishSelection);
      stage.removeEventListener('keyup', publishSelection);
    };
  }, [canCreate, onSelectionChange, pages]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (placingPinRef.current) {
          setPinPlacement(false);
          return;
        }
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (panel === null) return;
      const focusable = focusableElements(panel);
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      const inside = active instanceof Node && panel.contains(active);
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, setPinPlacement]);

  // The viewer is a modal surface. Without this, a wheel over the toolbar or
  // comment rail chains to the host page and the document behind it scrolls.
  useEffect(() => {
    const body = document.body;
    const previousOverflow = body.style.overflow;
    const previousOverscroll = body.style.overscrollBehavior;
    const previousPadding = body.style.paddingRight;
    const scrollbar = window.innerWidth - document.documentElement.clientWidth;
    body.style.overflow = 'hidden';
    body.style.overscrollBehavior = 'none';
    if (scrollbar > 0) body.style.paddingRight = `${scrollbar}px`;
    return () => {
      body.style.overflow = previousOverflow;
      body.style.overscrollBehavior = previousOverscroll;
      body.style.paddingRight = previousPadding;
    };
  }, []);

  const reportAnnotationError = (
    operation: PdfAnnotationOperation,
    error: unknown,
  ) => {
    onErrorRef.current?.(new PdfAnnotationViewerError(operation, error));
  };

  const threadErrorDetail = (error: unknown, fallback: string): string =>
    error instanceof Error && error.message ? error.message : fallback;

  const reportThreadError = (action: string, error: unknown): void => {
    onErrorRef.current?.(
      new Error(`Could not ${action} the PDF comment thread.`, {cause: error}),
    );
  };

  const createThread = async (input: PdfCreateThreadInput): Promise<void> => {
    if (onCreateThread === undefined) return;
    setPendingThreadCreate(null);
    setThreadMutationError(null);
    try {
      // The annotation is already durable before this host callback runs.
      await onCreateThread(input);
    } catch (error) {
      setPendingThreadCreate({
        input,
        message: threadErrorDetail(error, 'Could not create the comment thread.'),
      });
      reportThreadError('create', error);
    }
  };

  const persistAnnotation = async (input: CreateAnnotationInput) => {
    if (!canCreate || annotations === undefined) return;
    let created: PdfAnnotation;
    try {
      created = await annotations.create(input);
    } catch (error) {
      reportAnnotationError('create', error);
      return;
    }
    const refresh = annotationRefreshRef.current;
    if (refresh === null) return;
    setCommentsOpen(true);
    setSheetCollapsed(false);
    setActiveAnnotationId(created.id);
    await refresh();
    if (annotationRefreshRef.current !== refresh) return;
    // A text mark carries its quote as the comment body. A bare pin has no
    // text to quote, so the panel asks for the comment instead of inventing
    // a placeholder body.
    if (created.quote.trim() === '') return;
    await createThread({
      annotationId: created.id,
      assetId: created.assetId,
      page: created.page,
      quote: created.quote,
    });
  };

  const currentSelection = (): PdfTextSelection | null => {
    const stage = stageRef.current;
    return stage === null ? selectionRef.current : readSelectionRange(stage);
  };

  const createAnnotation = (input: CreateAnnotationInput): void => {
    if (hasUnreadableGlyphs(input.quote)) {
      setPendingMark(input);
      setPendingQuote(input.quote);
      setCommentsOpen(true);
      setSheetCollapsed(false);
      setThreadMutationError(null);
      return;
    }
    void persistAnnotation(input);
  };

  const createTextMark = (kind: TextAnnotationKind) => {
    const current = currentSelection();
    const info = current === null ? undefined : pages?.[current.page];
    if (current === null || info === undefined) return;
    const chars = textPages[current.page] ?? [];
    const quads = buildSelectionQuads({
      chars,
      start: current.start,
      end: current.end,
      page: info,
      viewport: {scale: 1, offsetX: 0, offsetY: 0, rotation: info.rotation},
    });
    if (quads.length === 0) return;
    createAnnotation({
      assetId: source.assetId,
      page: current.page,
      kind,
      geometry: {quads},
      quote: selectedText(chars, current),
      style: {},
      authorId: '',
    });
  };

  const createPin = () => {
    if (pages === null) return;
    const current = currentSelection();
    const pageIndex = current?.page ?? page - 1;
    const info = pages[pageIndex];
    if (info === undefined) return;
    const chars = current === null ? [] : (textPages[pageIndex] ?? []);
    let rect = {
      x: info.cropBox.w / 2 - PDF_PIN_SIZE / 2,
      y: info.cropBox.h / 2 - PDF_PIN_SIZE / 2,
      w: PDF_PIN_SIZE,
      h: PDF_PIN_SIZE,
    };
    if (current !== null) {
      const start = Math.min(current.start, current.end);
      const [anchor] = buildSelectionQuads({
        chars,
        start,
        end: start + 1,
        page: info,
        viewport: {scale: 1, offsetX: 0, offsetY: 0, rotation: info.rotation},
      });
      if (anchor === undefined) return;
      rect = {x: anchor.x, y: anchor.y, w: PDF_PIN_SIZE, h: PDF_PIN_SIZE};
    }
    createAnnotation({
      assetId: source.assetId,
      page: pageIndex,
      kind: 'pin',
      geometry: {rect},
      quote: current === null ? '' : selectedText(chars, current),
      style: {},
      authorId: '',
    });
  };

  /** Places a pin at a stage click, in page-local CropBox coordinates. */
  const placePinAt = (clientX: number, clientY: number): void => {
    if (pages === null) return;
    const stage = stageRef.current;
    const camera = cameraRef.current;
    if (stage === null || camera === null) return;
    const bounds = stage.getBoundingClientRect();
    const {x, y, scale} = camera.getState();
    const worldX = (clientX - bounds.left - x) / scale;
    const worldY = (clientY - bounds.top - y) / scale;
    const pageIndex = pages.findIndex((info, index) => {
      const top = offsetsRef.current[index] ?? 0;
      const left = (worldWidthRef.current - info.widthPt) / 2;
      return (
        worldX >= left &&
        worldX <= left + info.widthPt &&
        worldY >= top &&
        worldY <= top + info.heightPt
      );
    });
    if (pageIndex < 0) return;
    const info = pages[pageIndex]!;
    const pageLeft = (worldWidthRef.current - info.widthPt) / 2;
    const localX = worldX - pageLeft;
    const localY = worldY - (offsetsRef.current[pageIndex] ?? 0);
    // Annotation rects live in CropBox-local PDF space (origin bottom-left),
    // while the click is page-local from the top. Invert through the same
    // rotation-aware mapping the annotation layer renders with.
    const pdfRect = viewportRectToPdf(
      {
        left: localX - PDF_PIN_SIZE / 2,
        top: localY - PDF_PIN_SIZE / 2,
        width: PDF_PIN_SIZE,
        height: PDF_PIN_SIZE,
      },
      info,
      {scale: 1, offsetX: 0, offsetY: 0, rotation: info.rotation},
    );
    const rect = {
      x: Math.min(
        Math.max(0, pdfRect.x),
        Math.max(0, info.cropBox.w - pdfRect.w),
      ),
      y: Math.min(
        Math.max(0, pdfRect.y),
        Math.max(0, info.cropBox.h - pdfRect.h),
      ),
      w: PDF_PIN_SIZE,
      h: PDF_PIN_SIZE,
    };
    setPinPlacement(false);
    void persistAnnotation({
      assetId: source.assetId,
      page: pageIndex,
      kind: 'pin',
      geometry: {rect},
      quote: '',
      style: {},
      authorId: '',
    });
  };

  const pinPagePoint = (
    clientX: number,
    clientY: number,
    pageIndex: number,
  ): {x: number; y: number} | null => {
    const stage = stageRef.current;
    const camera = cameraRef.current;
    if (stage === null || camera === null) return null;
    const bounds = stage.getBoundingClientRect();
    const {x, y, scale} = camera.getState();
    const info = pages?.[pageIndex];
    const pageLeft =
      info === undefined ? 0 : (worldWidthRef.current - info.widthPt) / 2;
    return {
      x: (clientX - bounds.left - x) / scale - pageLeft,
      y: (clientY - bounds.top - y) / scale - (offsetsRef.current[pageIndex] ?? 0),
    };
  };

  const beginPinDrag = (
    annotation: PdfAnnotation,
    event: ReactPointerEvent<HTMLButtonElement>,
  ): void => {
    if (annotation.kind !== 'pin') return;
    const info = pages?.[annotation.page];
    if (info === undefined) return;
    const point = pinPagePoint(event.clientX, event.clientY, annotation.page);
    const anchor = annotation.geometry.rect;
    if (point === null || anchor === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    // The pointer is page-local from the top; the rect is PDF-space from the
    // bottom. Compare in the same displayed space or the pin jumps vertically.
    const displayed = pdfRectToViewport(
      anchor,
      info,
      {scale: 1, offsetX: 0, offsetY: 0, rotation: info.rotation},
    );
    const centerX = displayed.left + displayed.width / 2;
    const centerY = displayed.top + displayed.height / 2;
    pinDragRef.current = {
      pointerId: event.pointerId,
      id: annotation.id,
      page: annotation.page,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: point.x - centerX,
      offsetY: point.y - centerY,
      left: centerX,
      top: centerY,
      moved: false,
    };
    setPinDrag({
      id: annotation.id,
      page: annotation.page,
      left: centerX,
      top: centerY,
    });
  };

  const movePinDrag = (event: ReactPointerEvent<HTMLButtonElement>): void => {
    const drag = pinDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (
      Math.abs(event.clientX - drag.startX) +
        Math.abs(event.clientY - drag.startY) >
      3
    ) {
      drag.moved = true;
    }
    if (!drag.moved) return;
    const info = pages?.[drag.page];
    const point = pinPagePoint(event.clientX, event.clientY, drag.page);
    if (info === undefined || point === null) return;
    const left = Math.min(
      Math.max(PDF_PIN_SIZE / 2, point.x - drag.offsetX),
      info.widthPt - PDF_PIN_SIZE / 2,
    );
    const top = Math.min(
      Math.max(PDF_PIN_SIZE / 2, point.y - drag.offsetY),
      info.heightPt - PDF_PIN_SIZE / 2,
    );
    drag.left = left;
    drag.top = top;
    setPinDrag({id: drag.id, page: drag.page, left, top});
  };

  const endPinDrag = async (
    event: ReactPointerEvent<HTMLButtonElement>,
  ): Promise<void> => {
    const drag = pinDragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    pinDragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    setPinDrag(null);
    if (!drag.moved) return;
    const info = pages?.[drag.page];
    if (info === undefined || annotations === undefined) return;
    const rect = viewportRectToPdf(
      {
        left: drag.left - PDF_PIN_SIZE / 2,
        top: drag.top - PDF_PIN_SIZE / 2,
        width: PDF_PIN_SIZE,
        height: PDF_PIN_SIZE,
      },
      info,
      {scale: 1, offsetX: 0, offsetY: 0, rotation: info.rotation},
    );
    try {
      await annotations.update(drag.id, {geometry: {rect}});
      await annotationRefreshRef.current?.();
    } catch (error) {
      reportAnnotationError('update', error);
    }
  };

  const handleStageClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!placingPinRef.current) return;
    if (dragRef.current?.moved === true) return;
    placePinAt(event.clientX, event.clientY);
  };

  const activeAnnotation = annotationItems.find(
    (annotation) =>
      annotation.id === activeAnnotationId && annotation.page === page - 1,
  );
  const annotationPinsWithThreads = new Set(
    annotationItems
      .filter(
        (annotation) =>
          annotation.kind === 'pin' &&
          pdfThreadsForAnnotation(assetThreads, annotation.id, annotation.page)
            .length > 0,
      )
      .map((annotation) => annotation.id),
  );
  const activeThreads =
    activeAnnotationId === null
      ? []
      : pdfThreadsForAnnotation(assetThreads, activeAnnotationId, page - 1);
  const needsPinComment =
    activeAnnotation !== undefined &&
    activeAnnotation.kind === 'pin' &&
    activeThreads.length === 0 &&
    canCreate &&
    onCreateThread !== undefined;
  const activePendingThreadCreate =
    pendingThreadCreate?.input.annotationId === activeAnnotationId &&
    pendingThreadCreate.input.page === page - 1
      ? pendingThreadCreate
      : null;

  const selectAnnotation = (annotationId: string): void => {
    setCommentsOpen(true);
    setSheetCollapsed(false);
    setActiveAnnotationId(annotationId);
    setThreadMutationError(null);
    const thread = assetThreads.find(
      (candidate) =>
        candidate.anchor.annotationId === annotationId &&
        candidate.anchor.page === page - 1,
    );
    if (thread !== undefined) onOpenThread?.(thread.id);
  };

  const openThread = (thread: PdfCommentThread): void => {
    setCommentsOpen(true);
    setSheetCollapsed(false);
    setActiveAnnotationId(thread.anchor.annotationId);
    setThreadMutationError(null);
    onOpenThread?.(thread.id);
  };

  const runThreadMutation = async (
    action: string,
    operation: () => Promise<unknown>,
  ): Promise<boolean> => {
    setThreadMutationError(null);
    try {
      await operation();
      return true;
    } catch (error) {
      setThreadMutationError(
        threadErrorDetail(error, `Could not ${action} the comment thread.`),
      );
      reportThreadError(action, error);
      return false;
    }
  };

  const replyToThread = async (threadId: string): Promise<void> => {
    if (onReplyThread === undefined) return;
    const body = (replyBodies[threadId] ?? '').trim();
    if (body === '') return;
    const succeeded = await runThreadMutation('reply to', () =>
      onReplyThread(threadId, body),
    );
    if (succeeded) {
      setReplyBodies((previous) => ({...previous, [threadId]: ''}));
    }
  };

  const deleteActiveAnnotation = async () => {
    if (!canCreate || annotations === undefined || activeAnnotation === undefined) {
      return;
    }
    try {
      await annotations.delete(activeAnnotation.id);
      if (annotationRefreshRef.current === null) return;
      setPendingThreadCreate((current) =>
        current?.input.annotationId === activeAnnotation.id ? null : current,
      );
      // Keep the active id: an orphaned thread stays readable and explicitly
      // resolvable/deletable after its mark is gone.
      await annotationRefreshRef.current();
    } catch (error) {
      reportAnnotationError('delete', error);
    }
  };

  const goToPage = useCallback(
    (target: number) => {
      if (pageCount === null) return;
      const next = Math.min(Math.max(1, target), pageCount);
      if (next === pageRef.current) return;
      pageRef.current = next;
      setPage(next);
      onPageChange?.(next);
      const camera = cameraRef.current;
      const stage = stageRef.current;
      const info = pages?.[next - 1];
      if (camera !== null) {
        if (stage !== null && info !== undefined) {
          const {scale} = camera.getState();
          // No top margin on a jump: the previous page ends 16pt above this
          // one, and a 24px margin would keep its last 8px "visible", so the
          // old page would never be released.
          camera.setTransform(
            scale,
            (stage.clientWidth - worldWidthRef.current * scale) / 2,
            -(offsetsRef.current[next - 1] ?? 0) * scale,
          );
        } else {
          const targetY = -(offsetsRef.current[next - 1] ?? 0);
          camera.pan(0, targetY - camera.getState().y);
          camera.settle();
        }
      }
    },
    [pageCount, onPageChange, pages],
  );

  /**
   * Jumps to a thread from the document-wide list, selects its annotation and
   * centres the pin (not just the page top) so long pages actually reveal it.
   * Orphaned threads still navigate to their recorded page.
   */
  const jumpToThread = (thread: PdfCommentThread): void => {
    setCommentsOpen(true);
    setSheetCollapsed(true);
    setThreadMutationError(null);
    setActiveAnnotationId(thread.anchor.annotationId);
    onOpenThread?.(thread.id);
    goToPage(thread.anchor.page + 1);
    try {
      railRef.current?.scrollTo({top: 0});
    } catch {
      // jsdom has no layout scroll; the list is still rendered.
    }
    const camera = cameraRef.current;
    const stage = stageRef.current;
    const info = pages?.[thread.anchor.page];
    if (camera === null || stage === null || info === undefined) return;
    if (stage.clientWidth <= 0 || stage.clientHeight <= 0) return;
    const annotation = annotationItems.find(
      (candidate) => candidate.id === thread.anchor.annotationId,
    );
    const rect =
      annotation?.geometry.rect ?? annotation?.geometry.quads?.[0] ?? null;
    if (rect === null) return;
    const displayed = pdfRectToViewport(rect, info, {
      scale: 1,
      offsetX: 0,
      offsetY: 0,
      rotation: info.rotation,
    });
    const {scale} = camera.getState();
    const pageOffset = offsetsRef.current[thread.anchor.page] ?? 0;
    camera.setTransform(
      scale,
      (stage.clientWidth - worldWidthRef.current * scale) / 2,
      -pageOffset * scale -
        (displayed.top + displayed.height / 2) * scale +
        stage.clientHeight * 0.38,
    );
    camera.settle();
  };

  const zoomBy = useCallback((factor: number) => {
    const camera = cameraRef.current;
    const stage = stageRef.current;
    if (camera === null) return;
    const current = camera.getState();
    const desired = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, current.scale * factor),
    );
    if (desired === current.scale) return;
    userZoomedRef.current = true;
    camera.zoomAt(desired / current.scale, {
      x: (stage?.clientWidth ?? current.viewportWidth) / 2,
      y: (stage?.clientHeight ?? current.viewportHeight) / 2,
    });
    camera.settle();
  }, []);

  const fitWidth = useCallback(() => {
    userZoomedRef.current = false;
    fitPageRef.current?.(Math.max(0, pageRef.current - 1));
  }, []);

  // Page navigation keys, ignored while typing in find or a comment field.
  useEffect(() => {
    const handlePageKeys = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)
      ) {
        return;
      }
      if (event.key === 'PageDown') {
        event.preventDefault();
        goToPage(pageRef.current + 1);
      } else if (event.key === 'PageUp') {
        event.preventDefault();
        goToPage(pageRef.current - 1);
      } else if (event.key === 'Home') {
        event.preventDefault();
        goToPage(1);
      } else if (event.key === 'End') {
        event.preventDefault();
        goToPage(pageCount ?? 1);
      }
    };
    document.addEventListener('keydown', handlePageKeys);
    return () => document.removeEventListener('keydown', handlePageKeys);
  }, [goToPage, pageCount]);

  const goToMatch = useCallback(
    (direction: -1 | 1) => {
      if (findResults.length === 0) return;
      const next =
        (currentFindMatch + direction + findResults.length) %
        findResults.length;
      setActiveFindMatch(next);
      goToPage((findResults[next]?.page ?? 0) + 1);
    },
    [currentFindMatch, findResults, goToPage],
  );

  const handleBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.target === event.currentTarget) onClose();
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (
      event.target instanceof Element &&
      event.target.closest(
        '.lce-pdf-text-layer, [data-pdf-annotation-pin], [data-pdf-thread-pin]',
      ) !== null
    ) {
      return;
    }
    dragRef.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag?.id !== event.pointerId) return;
    if (
      Math.abs(event.clientX - drag.startX) +
        Math.abs(event.clientY - drag.startY) >
      4
    ) {
      drag.moved = true;
    }
    cameraRef.current?.pan(event.clientX - drag.x, event.clientY - drag.y);
    drag.x = event.clientX;
    drag.y = event.clientY;
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.id !== event.pointerId) return;
    dragRef.current = null;
    cameraRef.current?.settle();
  };

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    const camera = cameraRef.current;
    if (camera === null) return;
    if (event.ctrlKey || event.metaKey) {
      const bounds = stageRef.current?.getBoundingClientRect();
      const currentScale = camera.getState().scale;
      const desired = Math.min(
        8,
        Math.max(0.25, currentScale * Math.exp(-event.deltaY * 0.002)),
      );
      userZoomedRef.current = true;
      camera.zoomAt(desired / currentScale, {
        x: event.clientX - (bounds?.left ?? 0),
        y: event.clientY - (bounds?.top ?? 0),
      });
    } else {
      camera.pan(-event.deltaX, -event.deltaY);
    }
  };

  let status: JSX.Element | null = null;
  if (state.status === 'loading') {
    status = (
      <p className="lce-pdf-status" role="status">
        Loading PDF…
      </p>
    );
  } else if (state.status === 'empty') {
    status = (
      <p className="lce-pdf-status" role="status">
        This document has no pages.
      </p>
    );
  } else if (state.status === 'error') {
    status = (
      <p className="lce-pdf-status lce-pdf-status-error" role="alert">
        {ERROR_HEADLINES[state.error.code]}
        {state.error.message ? (
          <span className="lce-pdf-error-detail"> {state.error.message}</span>
        ) : null}
      </p>
    );
  }

  const offsets = pages === null ? [] : pageOffsets(pages);
  const worldWidth = Math.max(0, ...(pages ?? []).map((info) => info.widthPt));
  const worldHeight =
    pages === null || pages.length === 0
      ? 0
      : (offsets.at(-1) ?? 0) + (pages.at(-1)?.heightPt ?? 0);

  return createPortal(
    <div
      aria-label={source.title ? `PDF: ${source.title}` : 'PDF'}
      aria-modal="true"
      className="lce-pdf-backdrop"
      onClick={handleBackdrop}
      role="dialog"
    >
      <div className="lce-pdf-panel" ref={panelRef} tabIndex={-1}>
        <style>{TEXT_FIND_STYLES}</style>
        <div className="lce-pdf-toolbar">
          <div className="lce-pdf-toolbar-title">
            <span className="lce-pdf-title">{source.title}</span>
          </div>
          <div className="lce-pdf-toolbar-tools">
            <button
              aria-label="Previous page"
              className="lce-pdf-button"
              disabled={pageCount === null || page <= 1}
              onClick={() => goToPage(page - 1)}
              title="Previous page"
              type="button"
            >
              ‹
            </button>
            {pageCount !== null ? (
              <span className="lce-pdf-page-indicator" role="status">
                {`${page} / ${pageCount}`}
              </span>
            ) : null}
            <button
              aria-label="Next page"
              className="lce-pdf-button"
              disabled={pageCount === null || page >= pageCount}
              onClick={() => goToPage(page + 1)}
              title="Next page"
              type="button"
            >
              ›
            </button>
            <div aria-label="PDF zoom" className="lce-pdf-zoom" role="group">
              <button
                aria-label="Zoom out"
                className="lce-pdf-button"
                disabled={zoom <= MIN_ZOOM}
                onClick={() => zoomBy(1 / 1.25)}
                title="Zoom out"
                type="button"
              >
                −
              </button>
              <span className="lce-pdf-zoom-label">
                {Math.round(zoom * 100)}%
              </span>
              <button
                aria-label="Zoom in"
                className="lce-pdf-button"
                disabled={zoom >= MAX_ZOOM}
                onClick={() => zoomBy(1.25)}
                title="Zoom in"
                type="button"
              >
                +
              </button>
              <button
                aria-label="Fit page"
                className="lce-pdf-button"
                onClick={fitWidth}
                title="Fit the whole page"
                type="button"
              >
                Fit
              </button>
            </div>
            {assetThreads.length > 0 ? (
              <button
                aria-label="Toggle comments"
                aria-pressed={commentsOpen}
                className="lce-pdf-button lce-pdf-comments-toggle"
                onClick={() => {
                  if (commentsOpen) {
                    setCommentsOpen(false);
                  } else {
                    setCommentsOpen(true);
                    setSheetCollapsed(false);
                  }
                }}
                title="Show or hide comments"
                type="button"
              >
                Comments
                <span className="lce-pdf-comments-count">
                  {assetThreads.length}
                </span>
              </button>
            ) : null}
            {canCreate ? (
              <div
                aria-label="PDF annotation tools"
                className="lce-pdf-annotation-tools"
                role="group"
              >
                {(['highlight', 'underline', 'strikeout'] as const).map((kind) => (
                  <button
                    className="lce-pdf-button"
                    disabled={pages === null || selection === null}
                    key={kind}
                    onClick={() => createTextMark(kind)}
                    onMouseDown={(event) => event.preventDefault()}
                    type="button"
                  >
                    {kind.charAt(0).toUpperCase() + kind.slice(1)}
                  </button>
                ))}
                <button
                  aria-label="Pin"
                  aria-pressed={placingPin}
                  className="lce-pdf-button"
                  disabled={pages === null}
                  onClick={() => {
                    // A text selection anchors the pin to that text; with no
                    // selection the next click on the page picks the spot.
                    if (selection !== null) createPin();
                    else setPinPlacement(!placingPinRef.current);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  title={
                    selection !== null
                      ? 'Pin the selected text'
                      : 'Click the page to place a pin'
                  }
                  type="button"
                >
                  Pin
                </button>
                {activeAnnotation !== undefined ? (
                  <button
                    className="lce-pdf-button"
                    onClick={() => void deleteActiveAnnotation()}
                    onMouseDown={(event) => event.preventDefault()}
                    type="button"
                  >
                    Delete annotation
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className="lce-pdf-find" role="search">
              <input
                aria-label="Find in PDF"
                autoComplete="off"
                disabled={pages === null}
                onChange={(event) => {
                  setFindQuery(event.target.value);
                  setActiveFindMatch(0);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    goToMatch(event.shiftKey ? -1 : 1);
                  }
                }}
                placeholder="Find"
                type="text"
                value={findQuery}
              />
              <button
                aria-label="Previous match"
                className="lce-pdf-button"
                disabled={findResults.length === 0}
                onClick={() => goToMatch(-1)}
                title="Previous match"
                type="button"
              >
                ↑
              </button>
              {findQuery.length > 0 ? (
                <span aria-label="Find results">
                  {findResults.length === 0 ? 0 : currentFindMatch + 1}
                  {` / ${findResults.length}`}
                </span>
              ) : null}
              <button
                aria-label="Next match"
                className="lce-pdf-button"
                disabled={findResults.length === 0}
                onClick={() => goToMatch(1)}
                title="Next match"
                type="button"
              >
                ↓
              </button>
            </div>
          </div>
          <button
            aria-label="Close PDF"
            className="lce-pdf-close"
            onClick={onClose}
            ref={closeRef}
            type="button"
          >
            ×
          </button>
        </div>
        {commentsOpen &&
        (assetThreads.length > 0 ||
          activeThreads.length > 0 ||
          activePendingThreadCreate !== null ||
          needsPinComment ||
          pendingMark !== null) ? (
          <aside
            aria-label="PDF comment threads"
            className="lce-pdf-thread-panel"
            data-collapsed={String(sheetCollapsed)}
            ref={railRef}
          >
            <div className="lce-pdf-comments-header">
              <span aria-hidden="true" className="lce-pdf-sheet-handle" />
              <h2>
                Comments
                <span className="lce-pdf-comments-count">
                  {assetThreads.length}
                </span>
              </h2>
              {assetThreads.some((thread) => thread.resolved) ? (
                <label className="lce-pdf-comments-filter">
                  <input
                    checked={hideResolved}
                    onChange={(event) => setHideResolved(event.target.checked)}
                    type="checkbox"
                  />
                  Hide resolved comments
                </label>
              ) : null}
              <button
                aria-expanded={!sheetCollapsed}
                aria-label={
                  sheetCollapsed ? 'Expand comments' : 'Minimize comments'
                }
                className="lce-pdf-button lce-pdf-sheet-toggle"
                onClick={() => setSheetCollapsed((collapsed) => !collapsed)}
                type="button"
              >
                <span aria-hidden="true">{sheetCollapsed ? '⌃' : '⌄'}</span>
              </button>
            </div>
            {activeAnnotation === undefined && activeThreads.length > 0 ? (
              <p role="status">
                The annotation was deleted. This comment thread is no longer
                anchored; the thread itself was kept.
              </p>
            ) : null}
            {activePendingThreadCreate !== null ? (
              <div role="alert">
                <p>
                  {activePendingThreadCreate.message} The annotation was kept.
                </p>
                <button
                  className="lce-pdf-button"
                  onClick={() =>
                    void createThread(activePendingThreadCreate.input)
                  }
                  type="button"
                >
                  Retry create thread
                </button>
              </div>
            ) : null}
            {threadMutationError !== null ? (
              <p role="alert">{threadMutationError}</p>
            ) : null}
            {pendingMark !== null ? (
              <form
                aria-label="Review incomplete quote"
                className="lce-pdf-pin-comment"
                onSubmit={(event) => {
                  event.preventDefault();
                  const corrected = pendingQuote.trim();
                  if (corrected === '' || hasUnreadableGlyphs(corrected)) return;
                  const input = {...pendingMark, quote: corrected};
                  setPendingMark(null);
                  setPendingQuote('');
                  void persistAnnotation(input);
                }}
              >
                <p role="alert">
                  This PDF&apos;s embedded text has unreadable glyphs. Correct
                  the quoted text before saving the comment.
                </p>
                <label>
                  Corrected quote
                  <textarea
                    autoFocus
                    onChange={(event) => setPendingQuote(event.target.value)}
                    rows={3}
                    value={pendingQuote}
                  />
                </label>
                <div className="lce-pdf-pin-comment-actions">
                  <button
                    className="lce-pdf-button"
                    disabled={
                      pendingQuote.trim() === '' ||
                      hasUnreadableGlyphs(pendingQuote)
                    }
                    type="submit"
                  >
                    Save comment
                  </button>
                  <button
                    className="lce-pdf-button"
                    onClick={() => {
                      setPendingMark(null);
                      setPendingQuote('');
                    }}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : null}
            {needsPinComment && activeAnnotation !== undefined ? (
              <form
                aria-label="New pin comment"
                className="lce-pdf-pin-comment"
                onSubmit={(event) => {
                  event.preventDefault();
                  const body = pinComment.trim();
                  if (body === '') return;
                  setPinComment('');
                  void createThread({
                    annotationId: activeAnnotation.id,
                    assetId: activeAnnotation.assetId,
                    page: activeAnnotation.page,
                    quote: '',
                    body,
                  });
                }}
              >
                <label>
                  Comment on this pin
                  <textarea
                    autoFocus
                    onChange={(event) => setPinComment(event.target.value)}
                    placeholder="What should change here?"
                    rows={3}
                    value={pinComment}
                  />
                </label>
                <div className="lce-pdf-pin-comment-actions">
                  <button
                    className="lce-pdf-button"
                    disabled={pinComment.trim() === ''}
                    type="submit"
                  >
                    Add comment
                  </button>
                  <button
                    className="lce-pdf-button"
                    onClick={() => {
                      setPinComment('');
                      setActiveAnnotationId(null);
                    }}
                    type="button"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            ) : null}
            {activeThreads.map((thread) => {
              const replyBody = replyBodies[thread.id] ?? '';
              const number = threadNumbers.get(thread.id)?.number ?? 1;
              return (
                <section data-pdf-thread-panel={thread.id} key={thread.id}>
                  <p className="lce-pdf-comment-meta">
                    Page {thread.anchor.page + 1} · Comment {number}
                  </p>
                  {thread.quote !== '' ? (
                    <>
                      <blockquote dir="auto">{thread.quote}</blockquote>
                      {hasUnreadableGlyphs(thread.quote) ? (
                        <p className="lce-pdf-unreadable" role="status">
                          This quote still contains unreadable glyphs from the
                          PDF text layer.
                        </p>
                      ) : null}
                    </>
                  ) : null}
                  <strong>{thread.author.name}</strong>
                  {/* A text mark's body is its quote; the blockquote above
                      already shows it, so do not repeat it. */}
                  {thread.body !== thread.quote ? (
                    <p dir="auto">{thread.body}</p>
                  ) : null}
                  {thread.replies.length > 0 ? (
                    <ul>
                      {thread.replies.map((reply) => (
                        <li key={reply.id}>
                          <strong>{reply.author.name}</strong>
                          <p dir="auto">{reply.body}</p>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {canAnnotate && onResolveThread !== undefined ? (
                    <button
                      className="lce-pdf-button"
                      onClick={() =>
                        void runThreadMutation('resolve', () =>
                          onResolveThread(thread.id, !thread.resolved),
                        )
                      }
                      type="button"
                    >
                      {thread.resolved ? 'Reopen thread' : 'Resolve thread'}
                    </button>
                  ) : null}
                  {canAnnotate && onDeleteThread !== undefined ? (
                    <button
                      className="lce-pdf-button"
                      onClick={() =>
                        void runThreadMutation('delete', () =>
                          onDeleteThread(thread.id),
                        )
                      }
                      type="button"
                    >
                      Delete thread
                    </button>
                  ) : null}
                  {canAnnotate && onReplyThread !== undefined ? (
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        void replyToThread(thread.id);
                      }}
                    >
                      <label>
                        Reply to PDF thread
                        <textarea
                          onChange={(event) =>
                            setReplyBodies((previous) => ({
                              ...previous,
                              [thread.id]: event.target.value,
                            }))
                          }
                          rows={2}
                          value={replyBody}
                        />
                      </label>
                      <button
                        className="lce-pdf-button"
                        disabled={replyBody.trim() === ''}
                        type="submit"
                      >
                        Reply
                      </button>
                    </form>
                  ) : null}
                </section>
              );
            })}
            <section
              aria-label="All comments"
              className="lce-pdf-comment-list-section"
            >
              <h3>All comments</h3>
              {listedThreads.length > 0 ? (
                listedThreadGroups.map((group) => (
                  <section
                    className="lce-pdf-comment-group"
                    data-pdf-comment-group-page={group.page + 1}
                    key={group.page}
                  >
                    <h4>Page {group.page + 1}</h4>
                    <ol className="lce-pdf-comment-list">
                      {group.threads.map((thread) => {
                        const replies = thread.replies.length;
                        const number =
                          threadNumbers.get(thread.id)?.number ?? 1;
                        return (
                          <li key={thread.id}>
                            <button
                              aria-label={`Page ${group.page + 1}, comment ${number}, ${
                                thread.author.name
                              }: ${commentSummary(thread)}${
                                thread.resolved ? ', resolved' : ''
                              }`}
                              className="lce-pdf-comment-row"
                              data-pdf-comment-number={number}
                              data-pdf-comment-page={group.page + 1}
                              data-pdf-comment-thread-id={thread.id}
                              onClick={() => jumpToThread(thread)}
                              type="button"
                            >
                              <span className="lce-pdf-comment-row-top">
                                <span className="lce-pdf-comment-page">
                                  #{number}
                                </span>
                                <span className="lce-pdf-comment-author">
                                  {thread.author.name}
                                </span>
                                {thread.resolved ? (
                                  <span className="lce-pdf-comment-resolved">
                                    Resolved
                                  </span>
                                ) : null}
                              </span>
                              <span
                                className="lce-pdf-comment-snippet"
                                dir="auto"
                              >
                                {commentSummary(thread)}
                              </span>
                              {replies > 0 ? (
                                <span className="lce-pdf-comment-replies">
                                  {replies}{' '}
                                  {replies === 1 ? 'reply' : 'replies'}
                                </span>
                              ) : null}
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  </section>
                ))
              ) : (
                <p className="lce-pdf-comment-empty">
                  {assetThreads.length === 0
                    ? 'No comments yet.'
                    : hideResolved &&
                        listedThreads.length === 0 &&
                        assetThreads.every((thread) => thread.resolved)
                      ? 'All comments are resolved.'
                      : 'No other comments.'}
                </p>
              )}
            </section>
          </aside>
        ) : null}
        <div
          className={
            placingPin ? 'lce-pdf-stage lce-pdf-placing' : 'lce-pdf-stage'
          }
          onClick={handleStageClick}
          onPointerCancel={handlePointerEnd}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onWheel={handleWheel}
          ref={stageRef}
          style={{
            position: 'relative',
            overflow: 'hidden',
            minHeight: 360,
            touchAction: 'none',
          }}
        >
          {placingPin ? (
            <div className="lce-pdf-pin-hint" role="status">
              Click the page to place a pin · Esc to cancel
            </div>
          ) : null}
          {pages !== null ? (
            <div
              className="lce-pdf-transform"
              ref={worldRef}
              style={{
                position: 'relative',
                width: worldWidth,
                height: worldHeight,
                transformOrigin: '0 0',
                willChange: 'transform',
              }}
            >
              {mountedPages.map((pageIndex) => {
                const info = pages[pageIndex];
                if (info === undefined) return null;
                return (
                  <div
                    className="lce-pdf-page"
                    data-page={pageIndex + 1}
                    key={pageIndex}
                    style={{
                      position: 'absolute',
                      // Mixed page sizes share one centred document column.
                      left: (worldWidth - info.widthPt) / 2,
                      top: offsets[pageIndex] ?? 0,
                      width: info.widthPt,
                      height: info.heightPt,
                    }}
                  >
                    <div
                      aria-hidden="true"
                      className="lce-pdf-canvas-layer"
                      ref={(layer) => {
                        if (layer === null) canvasLayersRef.current.delete(pageIndex);
                        else canvasLayersRef.current.set(pageIndex, layer);
                      }}
                      style={{...LAYER_STYLE, pointerEvents: 'none'}}
                    />
                    <div
                      className="lce-pdf-text-layer"
                      ref={(layer) => {
                        if (layer === null) textLayersRef.current.delete(pageIndex);
                        else textLayersRef.current.set(pageIndex, layer);
                      }}
                      style={{...LAYER_STYLE, zIndex: 1}}
                    />
                    <PdfAnnotationLayer
                      activeId={activeAnnotationId}
                      annotations={annotationItems.filter(
                        (annotation) =>
                          !(
                            annotation.kind === 'pin' &&
                            annotationPinsWithThreads.has(annotation.id)
                          ),
                      )}
                      draggingId={pinDrag?.id ?? null}
                      onPinPointerDown={beginPinDrag}
                      onPinPointerMove={(_annotation, event) =>
                        movePinDrag(event)
                      }
                      onPinPointerUp={(_annotation, event) =>
                        void endPinDrag(event)
                      }
                      onSelect={selectAnnotation}
                      pageIndex={pageIndex}
                      viewport={{
                        ...info,
                        scale: 1,
                        offsetX: 0,
                        offsetY: 0,
                        rotation: info.rotation,
                      }}
                    />
                    <div
                      className="lce-pdf-thread-layer"
                      style={{...LAYER_STYLE, zIndex: 3, pointerEvents: 'none'}}
                    >
                      {annotationItems
                        .filter((annotation) => annotation.page === pageIndex)
                        .flatMap((annotation) => {
                          const anchoredThreads = pdfThreadsForAnnotation(
                            assetThreads,
                            annotation.id,
                            pageIndex,
                          );
                          const rect = pdfThreadAnchorRect(annotation);
                          if (rect === null) return [];
                          const viewport = {
                            ...info,
                            scale: 1,
                            offsetX: 0,
                            offsetY: 0,
                            rotation: info.rotation,
                          };
                          const displayed = pdfRectToViewport(
                            rect,
                            viewport,
                            viewport,
                          );
                          return anchoredThreads.map((thread, threadIndex) => {
                            const count = unresolvedPdfThreadCount(thread);
                            const number =
                              threadNumbers.get(thread.id)?.number ?? 1;
                            const style: CSSProperties = {
                              position: 'absolute',
                              left:
                                displayed.left +
                                displayed.width / 2 -
                                9 +
                                threadIndex * 16,
                              top: displayed.top + displayed.height / 2 - 9,
                              padding: 0,
                              border: 0,
                            };
                            return (
                              <button
                                aria-label={`Open PDF comment thread, page ${
                                  thread.anchor.page + 1
                                } comment ${number}${
                                  count > 0
                                    ? `, ${count} unresolved comments`
                                    : ', resolved'
                                }`}
                                className={
                                  pinDrag?.id === annotation.id
                                    ? 'lce-pdf-thread-pin lce-pdf-pin-dragging'
                                    : 'lce-pdf-thread-pin'
                                }
                                data-active={String(
                                  annotation.id === activeAnnotationId,
                                )}
                                data-annotation-id={annotation.id}
                                data-pdf-comment-number={number}
                                data-pdf-comment-page={thread.anchor.page + 1}
                                data-pdf-thread-id={thread.id}
                                data-pdf-thread-pin=""
                                data-resolved={String(thread.resolved)}
                                data-unresolved-count={count}
                                key={thread.id}
                                onClick={() => openThread(thread)}
                                onPointerCancel={(event) =>
                                  void endPinDrag(event)
                                }
                                onPointerDown={(event) =>
                                  beginPinDrag(annotation, event)
                                }
                                onPointerMove={movePinDrag}
                                onPointerUp={(event) => void endPinDrag(event)}
                                style={style}
                                title={
                                  thread.resolved ? 'Resolved thread' : 'Open thread'
                                }
                                type="button"
                              >
                                <span aria-hidden="true">{number}</span>
                              </button>
                            );
                          });
                        })}
                    </div>
                    {pinDrag !== null && pinDrag.page === pageIndex ? (
                      <div
                        aria-hidden="true"
                        className="lce-pdf-pin-drag"
                        style={{left: pinDrag.left, top: pinDrag.top}}
                      />
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {status}
        </div>
      </div>
    </div>,
    document.body,
  );
}
