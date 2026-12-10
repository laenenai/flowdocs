// @vitest-environment jsdom
// Integration tests for the PDF provider wiring. The `pdf` prop on
// CollaborativeEditor flows through `PdfProvider` into `PdfNode`: the block
// becomes an open button that mounts `PdfViewer` with the injected renderer,
// the page-1 cover prefers the host's `assets.pdf.loadThumbnail` hook and
// otherwise renders page 1 exactly once through the renderer at a small
// scale, and a document without a PDF block never touches the injected
// renderer. Every engine here is a test double; the real engine stays lazy
// (that proof lives in `lazy.test.ts` and `pdfiumRenderer.test.ts`).
//
// The cover cache is provider-scoped: co-mounted providers never share
// entries even for the same asset id, one provider's teardown clears only
// its own cache and aborts only its own renders, the cache is LRU-bounded,
// a render aborted mid-flight never wakes the engine, and the cover waits
// for the block to near the viewport — the viewer-open path never waits.
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {
  $getRoot,
  defineExtension,
  type AnyLexicalExtension,
  type LexicalEditor,
} from 'lexical';
import {afterEach, beforeEach, describe, expect, it, test, vi} from 'vitest';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';
import type {JSX} from 'react';
import type {AssetsConfig} from '../assets/types';
import {CollaborativeEditor} from '../CollaborativeEditor';
import {
  useCollaborationSession,
  type CollaborationSession,
} from '../useCollaborationSession';
import {
  PdfProvider as entryPdfProvider,
  usePdf as entryUsePdf,
} from '../index';
import {$createPdfNode, type PdfNodePayload} from './PdfNode';
import {PdfExtension} from './PdfExtension';
import {
  memoryPdfAnnotations,
  type PdfCommentThread,
  type PdfDocumentHandle,
  type PdfRenderer,
  type PdfViewerProps,
} from 'flowdoc-pdf/core';
import {
  PDF_THUMBNAIL_MAX_EDGE,
  PdfProvider,
  usePdf,
  type PdfProviderValue,
} from 'flowdoc-pdf/provider';

// Same session mocks as the CollaborativeEditor suite: a connected provider
// over an empty Y.Doc, so the rendered document is genuinely local.
vi.mock('@lexical/react/LexicalCollaborationPlugin', () => ({
  CollaborationPluginV2__EXPERIMENTAL: () => null,
}));
vi.mock('../useCollaborationSession', () => ({
  useCollaborationSession: vi.fn(),
}));

/**
 * Every props object handed to a mounted `PdfViewer`. The mock *delegates to
 * the real viewer* — all dialog behaviour below is the production code — it
 * only records the props, which have no DOM surface to assert on yet.
 */
const recordedViewerProps = vi.hoisted((): PdfViewerProps[] => []);

vi.mock('flowdoc-pdf/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('flowdoc-pdf/core')>();
  return {
    ...actual,
    PdfViewer: function PdfViewerRecorder(
      props: Parameters<typeof actual.PdfViewer>[0],
    ) {
      recordedViewerProps.push(props);
      return actual.PdfViewer(props);
    },
  };
});

/** Captures the editor of a `debug` render, exactly as the extensions suite does. */
const editorCapture = vi.hoisted((): {editor: LexicalEditor | null} => ({
  editor: null,
}));

vi.mock('../DebugPanel', () => ({
  DebugPanel: (props: {editor: LexicalEditor}) => {
    editorCapture.editor = props.editor;
    return null;
  },
}));

const sessions: CollaborationSession[] = [];
const provider = {
  configuration: {websocketProvider: {status: 'connected'}},
  attach: vi.fn(),
  destroy: vi.fn(),
  off: vi.fn(),
  on: vi.fn(),
  sendStateless: vi.fn(),
};

const createObjectURL = vi.fn<(blob: Blob) => string>();
const revokeObjectURL = vi.fn<(url: string) => void>();
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const originalGetContext = HTMLCanvasElement.prototype.getContext;
const originalToBlob = HTMLCanvasElement.prototype.toBlob;
let objectUrlCounter = 0;

/**
 * jsdom has no canvas implementation (`getContext` returns null), so the
 * renderer-cover tests stub the two browser seams the cover uses: the 2D
 * context and the PNG encoder. Both are restored in `afterEach` — always,
 * even when a test fails midway — so no later test sees a stale seam. The
 * production code under test is untouched; without the stub its typed
 * 'no canvas' error degrades the block to the file icon, which is the
 * correct jsdom behaviour.
 */
function stubCanvasEncode(): void {
  const context = {drawImage: vi.fn(), putImageData: vi.fn()};
  HTMLCanvasElement.prototype.getContext =
    (() => context) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toBlob = ((callback: (blob: Blob | null) => void) => {
    callback(new Blob(['page-one-png'], {type: 'image/png'}));
  }) as typeof HTMLCanvasElement.prototype.toBlob;
}

/**
 * Controllable IntersectionObserver double: records instances, observed
 * elements, and disconnects, and lets a test report intersection on demand.
 * The environment has no native observer, so installing this fake activates
 * the production gating path; without it the cover renders immediately
 * (the documented fallback).
 */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  callback: IntersectionObserverCallback;
  options: IntersectionObserverInit | undefined;
  observed: Element[] = [];
  disconnected = false;

  constructor(
    callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit,
  ) {
    this.callback = callback;
    this.options = options;
    FakeIntersectionObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.observed.push(element);
  }

  disconnect(): void {
    this.disconnected = true;
  }

  /** Test seam: report every observed element as intersecting. */
  intersect(): void {
    this.callback(
      this.observed.map((element) => ({
        isIntersecting: true,
        target: element,
      })) as unknown as IntersectionObserverEntry[],
      this as unknown as IntersectionObserver,
    );
  }
}

/** Installs the fake observer (cleared by `vi.unstubAllGlobals`). */
function stubIntersectionObserver(): void {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
}

/** Fake engine double whose handle records every contract call. */
function makeRenderer(pageCount: number): PdfRenderer & {
  open: ReturnType<typeof vi.fn>;
  handle: PdfDocumentHandle & {
    bitmap: {width: number; height: number; close: ReturnType<typeof vi.fn>};
    pageInfo: ReturnType<typeof vi.fn>;
    renderTile: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
} {
  const bitmap = {width: 247, height: 320, close: vi.fn()};
  const handle = {
    bitmap,
    close: vi.fn(),
    pageCount: vi.fn((): number => pageCount),
    pageInfo: vi.fn(async () => ({
      cropBox: {x: 0, y: 0, w: 612, h: 792},
      heightPt: 792,
      mediaBox: {x: 0, y: 0, w: 612, h: 792},
      rotation: 0,
      userUnit: 1,
      widthPt: 612,
    })),
    renderTile: vi.fn(async (): Promise<ImageBitmap | ImageData> => bitmap),
    textPage: vi.fn(async () => []),
  };
  return {handle, open: vi.fn(async () => handle)};
}

/** The block the tests open; its asset id is the brief's literal 'asset'. */
const seededBlock: PdfNodePayload = {
  assetId: 'asset',
  title: 'Contract',
  pageCount: 2,
  width: 612,
  height: 792,
};

/**
 * Inserts the given blocks on editor construction, so the document really
 * contains `lce-pdf` nodes without any collaboration binding (the plugin is
 * mocked). Defined at module scope like every extension array: the composer
 * rebuilds the editor when the identity changes.
 */
function insertPdfBlocksExtension(
  payloads: readonly PdfNodePayload[],
): AnyLexicalExtension {
  return defineExtension({
    name: `test/insert-pdf-blocks/${payloads.length}`,
    afterRegistration(editor: LexicalEditor) {
      editor.update(() => {
        $getRoot().append(...payloads.map((payload) => $createPdfNode(payload)));
      });
      return () => {};
    },
  });
}

const singleBlockExtensions = [
  PdfExtension,
  insertPdfBlocksExtension([seededBlock]),
] as const;
const twinBlockExtensions = [
  PdfExtension,
  insertPdfBlocksExtension([seededBlock, seededBlock]),
] as const;

/**
 * One more distinct asset than the cover-cache cap
 * (`PDF_THUMBNAIL_CACHE_MAX_ENTRIES`, 64 in production), for the eviction
 * tests: loading all of them must push the first entry out of the cache.
 */
const CAP_DISTINCT_ASSETS = 65;
const capPayloads: PdfNodePayload[] = Array.from(
  {length: CAP_DISTINCT_ASSETS},
  (_, index) => ({
    assetId: `cap-asset-${index}`,
    title: `Cap ${index}`,
    pageCount: 1,
    width: 612,
    height: 792,
  }),
);
// All distinct assets, then the first one again — by then it was evicted.
const capEvictionBlockExtensions = [
  PdfExtension,
  insertPdfBlocksExtension([
    ...capPayloads,
    {...capPayloads[0], title: 'Cap 0 again'},
  ]),
] as const;
// Exactly the cap's worth of distinct assets, then the most recent one
// again — a within-cap reload that must be served from the cache.
const capHitBlockExtensions = [
  PdfExtension,
  insertPdfBlocksExtension([
    ...capPayloads.slice(0, -1),
    {...capPayloads[CAP_DISTINCT_ASSETS - 2], title: 'Cap last again'},
  ]),
] as const;

/** Default adapter whose `pdf.loadThumbnail` serves a host page-1 image. */
const defaultHostAssets: AssetsConfig = {
  fetch: async () => new Blob(),
  upload: async () => {
    throw new Error('uploads are not part of this suite');
  },
  pdf: {
    loadThumbnail: async () => new Blob(['host-page-one'], {type: 'image/jpeg'}),
  },
};

/**
 * A CollaborativeEditor whose document contains PDF blocks, mirroring how a
 * host opts in: `PdfExtension` in `extensions`, the `pdf` wiring, and the
 * asset adapter for host-served thumbnails.
 */
function EditorWithPdf({
  assets,
  debug = false,
  extensions = singleBlockExtensions,
  pdf,
}: {
  assets?: AssetsConfig | null;
  debug?: boolean;
  extensions?: readonly AnyLexicalExtension[];
  pdf?: PdfProviderValue;
}): JSX.Element {
  const resolvedAssets =
    assets === undefined ? defaultHostAssets : (assets ?? undefined);
  return (
    <CollaborativeEditor
      assets={resolvedAssets}
      collabUrl="ws://collab.test"
      debug={debug}
      documentId="doc-pdf-block"
      extensions={extensions}
      pdf={pdf}
      placeholder="Document"
      user={{id: 'actor', name: 'Actor', color: '#000000'}}
    />
  );
}

beforeEach(() => {
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  objectUrlCounter = 0;
  editorCapture.editor = null;
  FakeIntersectionObserver.instances = [];
  createObjectURL.mockImplementation(
    () => `blob:pdf-provider-test-${objectUrlCounter++}`,
  );
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: createObjectURL,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: revokeObjectURL,
    writable: true,
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const doc = new Y.Doc();
  const session: CollaborationSession = {
    awareness: new Awareness(doc),
    doc,
    lexicalProvider: provider as unknown as CollaborationSession['lexicalProvider'],
    provider: provider as unknown as CollaborationSession['provider'],
  };
  sessions.push(session);
  vi.mocked(useCollaborationSession).mockReturnValue({error: null, session});
});

afterEach(() => {
  cleanup();
  // Always restore the stubbed browser seams, even when a test fails midway.
  HTMLCanvasElement.prototype.getContext = originalGetContext;
  HTMLCanvasElement.prototype.toBlob = originalToBlob;
  recordedViewerProps.length = 0;
  for (const session of sessions.splice(0)) {
    session.provider.destroy();
    session.awareness.destroy();
    session.doc.destroy();
  }
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  if (originalCreateObjectURL === undefined) {
    delete (URL as unknown as {createObjectURL?: unknown}).createObjectURL;
  } else {
    URL.createObjectURL = originalCreateObjectURL;
  }
  if (originalRevokeObjectURL === undefined) {
    delete (URL as unknown as {revokeObjectURL?: unknown}).revokeObjectURL;
  } else {
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

test('opens the viewer with the injected renderer and loads bytes once', async () => {
  const fakeRenderer = makeRenderer(2);
  const loadBytesSpy = vi.fn(
    async (_assetId: string, _signal?: AbortSignal) => new ArrayBuffer(0),
  );
  render(<EditorWithPdf pdf={{renderer: fakeRenderer, loadBytes: loadBytesSpy}} />);

  fireEvent.click(screen.getByRole('button', {name: /open .*pdf/i}));

  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe(
    'PDF: Contract',
  );
  expect(loadBytesSpy).toHaveBeenCalledWith('asset', expect.any(AbortSignal));
  // Exactly one byte load for the open: the cover went through the host's
  // thumbnail hook, and the dialog lifecycle never re-runs the pipeline.
  expect(loadBytesSpy).toHaveBeenCalledTimes(1);
  expect(fakeRenderer.open).toHaveBeenCalledTimes(1);
});

describe('CollaborativeEditor pdf wiring', () => {
  it('keeps blocks inert without the pdf prop and opens no viewer', async () => {
    render(<EditorWithPdf />);

    // The cover still renders through the host thumbnail hook…
    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    // …but stays a plain cover: no open button, and a click never opens one.
    expect(screen.queryByRole('button', {name: /open/i})).toBeNull();
    fireEvent.click(screen.getByRole('img', {name: 'Contract'}));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders only the file-icon fallback when the host disables PDFs', async () => {
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const loadThumbnail = vi.fn(async () => new Blob(['host-cover']));
    render(
      <EditorWithPdf
        assets={{fetch: vi.fn(), upload: vi.fn(), pdf: {loadThumbnail}}}
        pdf={{renderer, loadBytes, pdfEnabled: false}}
      />,
    );

    const fallback = await screen.findByRole('img', {name: 'Contract (PDF, 2 pages)'});
    expect(fallback.className).toContain('lce-pdf-fallback');
    expect(screen.queryByRole('button', {name: /open .*pdf/i})).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(loadThumbnail).not.toHaveBeenCalled();
    expect(loadBytes).not.toHaveBeenCalled();
    expect(renderer.open).not.toHaveBeenCalled();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('closes an open viewer and retires its thumbnail scope when disabled', async () => {
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const loadThumbnail = vi.fn(async () => new Blob(['host-cover']));
    const assets = {fetch: vi.fn(), upload: vi.fn(), pdf: {loadThumbnail}};
    const view = render(<EditorWithPdf assets={assets} pdf={{renderer, loadBytes}} />);
    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: /open .*pdf/i}));
    expect(await screen.findByRole('dialog')).toBeTruthy();

    view.rerender(
      <EditorWithPdf assets={assets} pdf={{renderer, loadBytes, pdfEnabled: false}} />,
    );

    expect(await screen.findByRole('img', {name: 'Contract (PDF, 2 pages)'})).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', {name: /open .*pdf/i})).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:pdf-provider-test-0');
  });

  it('never touches the injected renderer for a document without PDF blocks', async () => {
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    render(
      <CollaborativeEditor
        collabUrl="ws://collab.test"
        documentId="doc-no-pdf-blocks"
        pdf={{renderer, loadBytes}}
        placeholder="Document"
        user={{id: 'actor', name: 'Actor', color: '#000000'}}
      />,
    );

    await waitFor(() =>
      expect(document.querySelector('.lce-content')).not.toBeNull(),
    );
    // Flush any effect-scheduled microtask before judging laziness.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(renderer.open).not.toHaveBeenCalled();
    expect(loadBytes).not.toHaveBeenCalled();
  });

  it('closes the viewer through the block and returns focus to it', async () => {
    const fakeRenderer = makeRenderer(2);
    const loadBytesSpy = vi.fn(async () => new ArrayBuffer(0));
    render(<EditorWithPdf pdf={{renderer: fakeRenderer, loadBytes: loadBytesSpy}} />);

    const openButton = screen.getByRole('button', {name: /open .*pdf/i});
    fireEvent.click(openButton);
    expect(await screen.findByRole('dialog')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', {name: 'Close PDF'}));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(openButton);
    // The viewer released the document handle when it closed.
    expect(fakeRenderer.handle.close).toHaveBeenCalledTimes(1);
  });

  it('forwards comments, thread callbacks, annotations, and canAnnotate to the viewer', async () => {
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const comments: PdfCommentThread[] = [];
    const annotations = memoryPdfAnnotations();
    const onCreateThread = vi.fn(async () => comments[0]!);
    const onReplyThread = vi.fn(async () => undefined);
    const onResolveThread = vi.fn(async () => undefined);
    const onDeleteThread = vi.fn(async () => undefined);
    const onOpenThread = vi.fn();
    render(
      <EditorWithPdf
        pdf={{
          annotations,
          canAnnotate: false,
          comments,
          loadBytes,
          onCreateThread,
          onDeleteThread,
          onOpenThread,
          onReplyThread,
          onResolveThread,
          renderer,
        }}
      />,
    );

    fireEvent.click(screen.getByRole('button', {name: /open .*pdf/i}));
    expect(await screen.findByRole('dialog')).toBeTruthy();

    const props = recordedViewerProps.at(-1);
    expect(props?.threads).toBe(comments);
    expect(props?.onCreateThread).toBe(onCreateThread);
    expect(props?.onReplyThread).toBe(onReplyThread);
    expect(props?.onResolveThread).toBe(onResolveThread);
    expect(props?.onDeleteThread).toBe(onDeleteThread);
    expect(props?.onOpenThread).toBe(onOpenThread);
    expect(props?.annotations).toBe(annotations);
    expect(props?.canAnnotate).toBe(false);
    expect(props?.renderer).toBe(renderer);
    expect(props?.source.assetId).toBe('asset');
  });
});

describe('block cover through the provider', () => {
  it('prefers the host thumbnail hook and never wakes the renderer for it', async () => {
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const loadThumbnail = vi.fn(
      async () => new Blob(['host-page-one'], {type: 'image/jpeg'}),
    );
    render(
      <EditorWithPdf
        assets={{
          fetch: async () => new Blob(),
          upload: async () => {
            throw new Error('unused');
          },
          pdf: {loadThumbnail},
        }}
        pdf={{renderer, loadBytes}}
      />,
    );

    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    expect(loadThumbnail).toHaveBeenCalledWith(
      'asset',
      expect.any(AbortSignal),
    );
    expect(renderer.open).not.toHaveBeenCalled();

    // The renderer stays reserved for the viewer the block opens.
    fireEvent.click(screen.getByRole('button', {name: /open .*pdf/i}));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(renderer.open).toHaveBeenCalledTimes(1);
  });

  it('renders the cover through the renderer at a small scale and releases the engine', async () => {
    stubCanvasEncode();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(
      async (_assetId: string, _signal?: AbortSignal) => new ArrayBuffer(0),
    );
    render(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);

    const image = await screen.findByRole('img', {name: 'Contract'});
    expect(image.getAttribute('src')).toContain('blob:');
    expect(loadBytes).toHaveBeenCalledWith('asset', expect.any(AbortSignal));
    // Page 1 once, fitted to the cover budget: a full 612×792 page at 144
    // DPI costs a ~48 MB device buffer (M0 benchmark), so the cover must
    // render at the small scale and keep only the encoded blob.
    expect(renderer.open).toHaveBeenCalledTimes(1);
    expect(renderer.handle.renderTile).toHaveBeenCalledWith(
      0,
      {x: 0, y: 0, w: 612, h: 792},
      PDF_THUMBNAIL_MAX_EDGE / 792,
      0,
    );
    expect(renderer.handle.close).toHaveBeenCalledTimes(1);
    expect(renderer.handle.bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('renders page 1 once for sibling blocks of the same asset', async () => {
    stubCanvasEncode();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    render(
      <EditorWithPdf
        assets={null}
        extensions={twinBlockExtensions}
        pdf={{renderer, loadBytes}}
      />,
    );

    const images = await screen.findAllByRole('img', {name: 'Contract'});
    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image.getAttribute('src')).toContain('blob:');
    }
    // Both blocks share one cached render of page 1.
    expect(renderer.open).toHaveBeenCalledTimes(1);
    expect(renderer.handle.renderTile).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight renderer scope and starts with an empty cache after re-enabling', async () => {
    stubCanvasEncode();
    const renderer = makeRenderer(2);
    const signals: Array<AbortSignal | undefined> = [];
    let resolveFirst!: (bytes: ArrayBuffer) => void;
    const loadBytes = vi.fn(
      (_assetId: string, signal?: AbortSignal) =>
        new Promise<ArrayBuffer>((resolve) => {
          signals.push(signal);
          if (signals.length === 1) {
            resolveFirst = resolve;
          } else {
            resolve(new ArrayBuffer(0));
          }
        }),
    );
    const view = render(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);
    await waitFor(() => expect(loadBytes).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('img', {name: 'Loading Contract'})).toBeTruthy();

    view.rerender(
      <EditorWithPdf assets={null} pdf={{renderer, loadBytes, pdfEnabled: false}} />,
    );
    expect(
      await screen.findByRole('img', {name: 'Contract (PDF, 2 pages)'}),
    ).toBeTruthy();
    expect(signals[0]?.aborted).toBe(true);
    expect(renderer.open).not.toHaveBeenCalled();

    view.rerender(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);
    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    // A fresh scope reloads bytes instead of reusing the retired pending entry.
    expect(loadBytes).toHaveBeenCalledTimes(2);
    expect(renderer.open).toHaveBeenCalledTimes(1);

    // Late bytes from the retired scope cannot render into the new one.
    resolveFirst(new ArrayBuffer(4));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(renderer.open).toHaveBeenCalledTimes(1);
    expect(renderer.handle.pageInfo).toHaveBeenCalledTimes(1);
    expect(signals[1]?.aborted).toBe(false);
  });

  it('clears the rendered cover cache when the provider unmounts', async () => {
    stubCanvasEncode();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const first = render(
      <EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />,
    );
    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    expect(renderer.open).toHaveBeenCalledTimes(1);

    first.unmount();
    render(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);
    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    // The cache died with the first provider, so the fresh block re-renders.
    expect(renderer.open).toHaveBeenCalledTimes(2);
  });

  it('keeps the editor interactive while the cover renders and aborts on unmount', async () => {
    const signals: AbortSignal[] = [];
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(
      (_assetId: string, signal?: AbortSignal) =>
        new Promise<ArrayBuffer>(() => {
          if (signal !== undefined) {
            signals.push(signal);
          }
        }),
    );
    const view = render(
      <EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />,
    );

    // The block and its open button render without waiting for any byte.
    expect(screen.getByRole('button', {name: /open .*pdf/i})).toBeTruthy();
    expect(screen.getByRole('img', {name: 'Loading Contract'})).toBeTruthy();

    view.unmount();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('degrades to the file icon when the renderer cover fails, without caching the failure', async () => {
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => {
      throw new Error('asset is gone');
    });
    render(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);

    const fallback = await screen.findByRole('img', {
      name: 'Contract (PDF, 2 pages)',
    });
    expect(fallback.className).toContain('lce-pdf-fallback');
    expect(fallback.getAttribute('title')).toBe('asset is gone');

    // A failed render is not memoized: the next block retries.
    cleanup();
    render(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);
    expect(
      await screen.findByRole('img', {name: 'Contract (PDF, 2 pages)'}),
    ).toBeTruthy();
    expect(loadBytes).toHaveBeenCalledTimes(2);
  });
});

describe('provider-scoped thumbnail cache', () => {
  it('never shares cover entries between co-mounted providers', async () => {
    stubCanvasEncode();
    const rendererA = makeRenderer(2);
    const rendererB = makeRenderer(2);
    const loadBytesA = vi.fn(async () => new ArrayBuffer(1));
    const loadBytesB = vi.fn(async () => new ArrayBuffer(2));
    render(
      <>
        <EditorWithPdf
          assets={null}
          pdf={{renderer: rendererA, loadBytes: loadBytesA}}
        />
        <EditorWithPdf
          assets={null}
          pdf={{renderer: rendererB, loadBytes: loadBytesB}}
        />
      </>,
    );

    expect(
      await screen.findAllByRole('img', {name: 'Contract'}),
    ).toHaveLength(2);
    // Each provider rendered its own page 1 through its own engine and
    // bytes: the same asset id in another tenant never aliases a cover.
    expect(rendererA.open).toHaveBeenCalledTimes(1);
    expect(rendererB.open).toHaveBeenCalledTimes(1);
    const [bytesA] = vi.mocked(rendererA.open).mock.calls[0] ?? [];
    const [bytesB] = vi.mocked(rendererB.open).mock.calls[0] ?? [];
    expect((bytesA as ArrayBuffer).byteLength).toBe(1);
    expect((bytesB as ArrayBuffer).byteLength).toBe(2);
  });

  it("keeps one provider's cache intact when another provider unmounts", async () => {
    stubCanvasEncode();
    const rendererA = makeRenderer(2);
    const rendererB = makeRenderer(2);
    const loadBytesA = vi.fn(async () => new ArrayBuffer(1));
    const loadBytesB = vi.fn(async () => new ArrayBuffer(2));
    const view = render(
      <>
        <EditorWithPdf
          assets={null}
          key="a"
          pdf={{renderer: rendererA, loadBytes: loadBytesA}}
        />
        <EditorWithPdf
          assets={null}
          debug
          key="b"
          pdf={{renderer: rendererB, loadBytes: loadBytesB}}
        />
      </>,
    );
    expect(
      await screen.findAllByRole('img', {name: 'Contract'}),
    ).toHaveLength(2);
    expect(rendererB.open).toHaveBeenCalledTimes(1);
    const editorB = editorCapture.editor;
    expect(editorB).not.toBeNull();
    if (editorB === null) {
      throw new Error('Editor B was not captured.');
    }

    // Unmount provider A's editor. Provider B keeps its editor (stable
    // keys), and a fresh value object around the same renderer and loader
    // identities must not retire its cache either.
    view.rerender(
      <EditorWithPdf
        assets={null}
        debug
        key="b"
        pdf={{renderer: rendererB, loadBytes: loadBytesB}}
      />,
    );
    editorB.update(() => {
      $getRoot().append(
        $createPdfNode({...seededBlock, title: 'Contract again'}),
      );
    });

    expect(
      await screen.findByRole('img', {name: 'Contract again'}),
    ).toBeTruthy();
    // The late sibling block hit B's surviving cache — no re-render for
    // it, and A's teardown never touched B's entries.
    expect(rendererB.open).toHaveBeenCalledTimes(1);
  });

  it('evicts the least recently used cover beyond the cache cap', async () => {
    stubCanvasEncode();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    render(
      <EditorWithPdf
        assets={null}
        extensions={capEvictionBlockExtensions}
        pdf={{renderer, loadBytes}}
      />,
    );

    // The last block repeats the first asset — by then the cap evicted it,
    // so it must render again instead of hitting the cache.
    expect(
      await screen.findByRole('img', {name: 'Cap 0 again'}),
    ).toBeTruthy();
    expect(renderer.open).toHaveBeenCalledTimes(CAP_DISTINCT_ASSETS + 1);
  });

  it('serves within-cap reloads from the cache', async () => {
    stubCanvasEncode();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    render(
      <EditorWithPdf
        assets={null}
        extensions={capHitBlockExtensions}
        pdf={{renderer, loadBytes}}
      />,
    );

    expect(
      await screen.findByRole('img', {name: 'Cap last again'}),
    ).toBeTruthy();
    // Exactly the cap's worth of distinct assets, then a repeat of the
    // most recent one: served from the cache, never re-rendered.
    expect(renderer.open).toHaveBeenCalledTimes(CAP_DISTINCT_ASSETS - 1);
  });

  it('never opens or renders the document when teardown aborts after the bytes resolve', async () => {
    const renderer = makeRenderer(2);
    let resolveBytes!: (bytes: ArrayBuffer) => void;
    const loadBytes = vi.fn(
      (_assetId: string, _signal?: AbortSignal) =>
        new Promise<ArrayBuffer>((resolve) => {
          resolveBytes = resolve;
        }),
    );
    const view = render(
      <EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />,
    );
    await waitFor(() => expect(loadBytes).toHaveBeenCalledTimes(1));

    view.unmount();
    // The bytes arrive after the provider went away: the pending render
    // must die before it wakes the engine, not after.
    resolveBytes(new ArrayBuffer(4));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(renderer.open).not.toHaveBeenCalled();
    expect(renderer.handle.pageInfo).not.toHaveBeenCalled();
    expect(renderer.handle.renderTile).not.toHaveBeenCalled();
  });
});

describe('viewport thumbnail laziness', () => {
  it('waits for the block to near the viewport and never gates the viewer', async () => {
    stubCanvasEncode();
    stubIntersectionObserver();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    render(<EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />);

    const observer = FakeIntersectionObserver.instances[0];
    expect(observer).toBeDefined();
    // Covers preload with a generous margin around the viewport.
    expect(observer?.options?.rootMargin).toBe('200px');
    // Off-screen: the block renders as a skeleton and nothing loaded.
    expect(screen.getByRole('button', {name: /open .*pdf/i})).toBeTruthy();
    expect(screen.getByRole('img', {name: 'Loading Contract'})).toBeTruthy();
    expect(loadBytes).not.toHaveBeenCalled();
    expect(renderer.open).not.toHaveBeenCalled();

    // The explicit viewer path is never gated by visibility.
    fireEvent.click(screen.getByRole('button', {name: /open .*pdf/i}));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(renderer.open).toHaveBeenCalledTimes(1);

    // Nearing the viewport releases the cover render, once.
    observer?.intersect();
    expect(await screen.findByRole('img', {name: 'Contract'})).toBeTruthy();
    expect(renderer.open).toHaveBeenCalledTimes(2);
    expect(loadBytes).toHaveBeenCalledTimes(2);
    // The observer is done after the first intersection.
    expect(observer?.disconnected).toBe(true);
  });

  it('disconnects the observer when the block unmounts before intersecting', () => {
    stubIntersectionObserver();
    const renderer = makeRenderer(2);
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const view = render(
      <EditorWithPdf assets={null} pdf={{renderer, loadBytes}} />,
    );

    expect(FakeIntersectionObserver.instances).toHaveLength(1);
    const observer = FakeIntersectionObserver.instances[0];
    expect(observer.disconnected).toBe(false);
    expect(loadBytes).not.toHaveBeenCalled();

    view.unmount();
    expect(observer.disconnected).toBe(true);
  });
});

describe('PdfProvider', () => {
  it('exposes the value to consumers and null when omitted', () => {
    let seen: PdfProviderValue | null | undefined;
    function Probe(): null {
      seen = usePdf();
      return null;
    }

    const value = {
      renderer: makeRenderer(1),
      loadBytes: async () => new ArrayBuffer(0),
    };
    const view = render(
      <PdfProvider value={value}>
        <Probe />
      </PdfProvider>,
    );
    expect(seen).toBe(value);

    view.rerender(
      <PdfProvider>
        <Probe />
      </PdfProvider>,
    );
    expect(seen).toBeNull();
  });
});

describe('package entry exports', () => {
  it('exports the provider surface', () => {
    expect(entryPdfProvider).toBe(PdfProvider);
    expect(entryUsePdf).toBe(usePdf);
  });
});
