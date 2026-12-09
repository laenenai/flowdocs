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
import {buildSelectionQuads, pdfRectToViewport} from './viewer/selection';
import {
  pdfThreadAnchorRect,
  pdfThreadsForAnnotation,
  pdfThreadsForAsset,
  unresolvedPdfThreadCount,
} from './pdfThreads';
import {
  buildTextSpans,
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
const TEXT_FIND_STYLES = `
.lce-pdf-text-layer span::selection { background: rgba(50, 120, 220, 0.35); }
::highlight(flowdoc-pdf-find) { background-color: rgba(255, 213, 79, 0.45); }
::highlight(flowdoc-pdf-find-current) { background-color: rgba(255, 152, 0, 0.65); }
`;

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
): number[] {
  const top = -camera.y / camera.scale;
  const bottom = top + camera.viewportHeight / camera.scale;
  const visible: number[] = [];
  for (let index = 0; index < pages.length; index += 1) {
    const pageTop = offsets[index] ?? 0;
    const pageBottom = pageTop + (pages[index]?.heightPt ?? 0);
    if (pageBottom > top && pageTop < bottom) visible.push(index);
  }
  return visible;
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
    .join('');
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
  const [textPages, setTextPages] = useState<PdfTextChar[][]>([]);
  const [annotationItems, setAnnotationItems] = useState<PdfAnnotation[]>([]);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(
    null,
  );
  const [selection, setSelection] = useState<PdfTextSelection | null>(null);
  const [findQuery, setFindQuery] = useState('');
  const [activeFindMatch, setActiveFindMatch] = useState(0);
  const [pendingThreadCreate, setPendingThreadCreate] = useState<{
    input: PdfCreateThreadInput;
    message: string;
  } | null>(null);
  const [threadMutationError, setThreadMutationError] = useState<string | null>(
    null,
  );
  const [replyBodies, setReplyBodies] = useState<Record<string, string>>({});
  const handleRef = useRef<PdfDocumentHandle | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const cameraRef = useRef<Camera | null>(null);
  const schedulerRef = useRef<TileScheduler | null>(null);
  if (schedulerRef.current === null) schedulerRef.current = new TileScheduler();
  const pageRef = useRef(page);
  const offsetsRef = useRef<number[]>([]);
  const retainedPagesRef = useRef<number[]>([]);
  const canvasLayersRef = useRef(new Map<number, HTMLDivElement>());
  const textLayersRef = useRef(new Map<number, HTMLDivElement>());
  const generationRef = useRef(0);
  const measurementsRef = useRef(new Map<number, PageMeasurements>());
  const topologiesRef = useRef(new Map<number, string>());
  const fullPageScalesRef = useRef(new Map<number, number>());
  const dragRef = useRef<{id: number; x: number; y: number} | null>(null);
  const selectionRef = useRef<PdfTextSelection | null>(null);
  const annotationRefreshRef = useRef<(() => Promise<void>) | null>(null);
  const onErrorRef = useRef(onError);
  const canCreate = canAnnotate && annotations !== undefined;

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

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
          extracted = await handle.textPage(pageIndex);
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
    const scheduler = schedulerRef.current!;
    const camera = new Camera(world, {
      onSettle: (cameraState) => {
        const next = visiblePages(pages, offsets, cameraState);
        for (const previous of retainedPagesRef.current) {
          if (!next.includes(previous)) {
            scheduler.releasePage(previous);
            fullPageScalesRef.current.delete(previous);
          }
        }
        retainedPagesRef.current = next;
        const generation = ++generationRef.current;
        setRenderRequest({generation, pages: next, camera: cameraState});
      },
    });
    cameraRef.current = camera;
    const updateViewport = () => {
      camera.setViewport(
        stage.clientWidth || DEFAULT_VIEWPORT.width,
        stage.clientHeight || DEFAULT_VIEWPORT.height,
      );
    };
    updateViewport();
    const firstPage = Math.max(0, Math.min(pageRef.current - 1, pages.length - 1));
    const targetY = -(offsets[firstPage] ?? 0);
    if (targetY !== 0) camera.pan(0, targetY);
    camera.settle();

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
      generationRef.current += 1;
      scheduler.clear();
      canvasLayersRef.current.clear();
      textLayersRef.current.clear();
      retainedPagesRef.current = [];
      fullPageScalesRef.current.clear();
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
      const level = Math.round(Math.log2(camera.scale));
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
  }, [onClose]);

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
    setActiveAnnotationId(created.id);
    await refresh();
    if (annotationRefreshRef.current !== refresh) return;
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
    void persistAnnotation({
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
    void persistAnnotation({
      assetId: source.assetId,
      page: pageIndex,
      kind: 'pin',
      geometry: {rect},
      quote: current === null ? '' : selectedText(chars, current),
      style: {},
      authorId: '',
    });
  };

  const activeAnnotation = annotationItems.find(
    (annotation) =>
      annotation.id === activeAnnotationId && annotation.page === page - 1,
  );
  const activeThreads =
    activeAnnotationId === null
      ? []
      : pdfThreadsForAnnotation(assetThreads, activeAnnotationId, page - 1);
  const activePendingThreadCreate =
    pendingThreadCreate?.input.annotationId === activeAnnotationId &&
    pendingThreadCreate.input.page === page - 1
      ? pendingThreadCreate
      : null;

  const selectAnnotation = (annotationId: string): void => {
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
      if (camera !== null) {
        const targetY = -(offsetsRef.current[next - 1] ?? 0);
        camera.pan(0, targetY - camera.getState().y);
        camera.settle();
      }
    },
    [pageCount, onPageChange],
  );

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
    dragRef.current = {id: event.pointerId, x: event.clientX, y: event.clientY};
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag?.id !== event.pointerId) return;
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
              className="lce-pdf-button"
              disabled={pageCount === null || page <= 1}
              onClick={() => goToPage(page - 1)}
              type="button"
            >
              Previous page
            </button>
            {pageCount !== null ? (
              <span className="lce-pdf-page-indicator" role="status">
                {`${page} / ${pageCount}`}
              </span>
            ) : null}
            <button
              className="lce-pdf-button"
              disabled={pageCount === null || page >= pageCount}
              onClick={() => goToPage(page + 1)}
              type="button"
            >
              Next page
            </button>
            {canCreate ? (
              <div aria-label="PDF annotation tools" className="lce-pdf-annotation-tools">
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
                  className="lce-pdf-button"
                  disabled={pages === null}
                  onClick={createPin}
                  onMouseDown={(event) => event.preventDefault()}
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
                className="lce-pdf-button"
                disabled={findResults.length === 0}
                onClick={() => goToMatch(-1)}
                type="button"
              >
                Previous match
              </button>
              {findQuery.length > 0 ? (
                <span aria-label="Find results">
                  {findResults.length === 0 ? 0 : currentFindMatch + 1}
                  {` / ${findResults.length}`}
                </span>
              ) : null}
              <button
                className="lce-pdf-button"
                disabled={findResults.length === 0}
                onClick={() => goToMatch(1)}
                type="button"
              >
                Next match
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
        {(activeThreads.length > 0 || activePendingThreadCreate !== null) ? (
          <aside
            aria-label="PDF comment threads"
            className="lce-pdf-thread-panel"
          >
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
            {activeThreads.map((thread) => {
              const replyBody = replyBodies[thread.id] ?? '';
              return (
                <section data-pdf-thread-panel={thread.id} key={thread.id}>
                  {thread.quote !== '' ? (
                    <blockquote>{thread.quote}</blockquote>
                  ) : null}
                  <strong>{thread.author.name}</strong>
                  <p>{thread.body}</p>
                  {thread.replies.length > 0 ? (
                    <ul>
                      {thread.replies.map((reply) => (
                        <li key={reply.id}>
                          <strong>{reply.author.name}</strong>
                          <p>{reply.body}</p>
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
          </aside>
        ) : null}
        <div
          className="lce-pdf-stage"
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
              {(renderRequest?.pages ?? []).map((pageIndex) => {
                const info = pages[pageIndex];
                if (info === undefined) return null;
                return (
                  <div
                    className="lce-pdf-page"
                    data-page={pageIndex + 1}
                    key={pageIndex}
                    style={{
                      position: 'absolute',
                      left: 0,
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
                      annotations={annotationItems}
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
                            const top =
                              displayed.top >= 28
                                ? displayed.top - 24
                                : displayed.top + displayed.height + 4;
                            const style: CSSProperties = {
                              position: 'absolute',
                              left:
                                displayed.left +
                                displayed.width / 2 -
                                11 +
                                threadIndex * 24,
                              top,
                              width: 22,
                              height: 22,
                              padding: 0,
                              border: 0,
                              borderRadius: '50%',
                              background: thread.resolved
                                ? 'rgba(100, 116, 139, 0.9)'
                                : 'rgba(25, 118, 210, 0.95)',
                              color: 'white',
                              fontSize: 11,
                              pointerEvents: 'auto',
                            };
                            return (
                              <button
                                aria-label={`Open PDF comment thread${
                                  count > 0
                                    ? `, ${count} unresolved comments`
                                    : ', resolved'
                                }`}
                                data-pdf-thread-id={thread.id}
                                data-pdf-thread-pin=""
                                data-unresolved-count={count}
                                key={thread.id}
                                onClick={() => openThread(thread)}
                                style={style}
                                title={
                                  thread.resolved ? 'Resolved thread' : 'Open thread'
                                }
                                type="button"
                              >
                                <span aria-hidden="true">
                                  {count > 0 ? count : '✓'}
                                </span>
                              </button>
                            );
                          });
                        })}
                    </div>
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
