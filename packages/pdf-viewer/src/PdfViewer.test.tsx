// @vitest-environment jsdom
// Viewer contract tests with an injected fake engine: no PDF engine is imported
// by the shell, while tiling and page topology stay independently testable.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {PdfViewer} from './PdfViewer';
import {
  memoryPdfAnnotations,
  type PdfAnnotation,
  type PdfAnnotationsAdapter,
} from './annotations';
import type {PdfDocumentHandle, PdfRenderer} from './renderer';
import {readSelectionRange} from './viewer/textLayer';
import {
  PdfViewerError,
  type PdfCommentThread,
  type PdfTextChar,
  type PdfTextSelection,
  type PdfViewerProps,
  type PdfViewerSource,
} from './types';
import {
  PdfViewer as entryPdfViewer,
  PdfViewerError as entryPdfViewerError,
} from './core';

afterEach(() => {
  cleanup();
});

function fakeHandle(pageCount: number): PdfDocumentHandle {
  return {
    pageCount: vi.fn(() => pageCount),
    pageInfo: vi.fn(async () => ({
      cropBox: {x: 0, y: 0, w: 612, h: 792},
      heightPt: 792,
      mediaBox: {x: 0, y: 0, w: 612, h: 792},
      rotation: 0,
      userUnit: 1,
      widthPt: 612,
    })),
    renderTile: vi.fn(async (_page, clip, scale) => {
      return {
        width: Math.max(1, Math.round(clip.w * scale)),
        height: Math.max(1, Math.round(clip.h * scale)),
        close: vi.fn(),
      } as unknown as ImageBitmap;
    }),
    textPage: vi.fn(async () => []),
    close: vi.fn(),
  };
}

/** Fake engine double that records the bytes it was opened with. */
function fakeRenderer(options: {
  pageCount: number;
}): PdfRenderer & {handle: PdfDocumentHandle} {
  const handle = fakeHandle(options.pageCount);
  return {
    handle,
    open: vi.fn(async (_bytes: ArrayBuffer | Uint8Array) => handle),
  };
}

const source = {assetId: 'asset-1', title: 'Doc', pageCount: 3};
const emptyBytes = async () => new ArrayBuffer(0);

function fakeAnnotations(initial: readonly PdfAnnotation[] = []) {
  const store = memoryPdfAnnotations(initial);
  return {
    store,
    list: vi.fn(store.list),
    create: vi.fn(store.create),
    update: vi.fn(store.update),
    delete: vi.fn(store.delete),
    subscribe: vi.fn(store.subscribe),
  } satisfies PdfAnnotationsAdapter & {store: PdfAnnotationsAdapter};
}

function seedAnnotation(overrides: Partial<PdfAnnotation> = {}): PdfAnnotation {
  return {
    id: 'annotation-1',
    assetId: source.assetId,
    page: 0,
    kind: 'pin',
    geometry: {rect: {x: 100, y: 100, w: 12, h: 12}},
    quote: '',
    style: {},
    authorId: 'author-1',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

function seedThread(overrides: Partial<PdfCommentThread> = {}): PdfCommentThread {
  return {
    id: 'thread-1',
    documentId: 'document-1',
    quote: '',
    body: 'A review comment',
    author: {id: 'author-1', name: 'Ada'},
    anchor: {
      kind: 'pdf',
      assetId: source.assetId,
      annotationId: 'annotation-1',
      page: 0,
    },
    resolved: false,
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    replies: [],
    ...overrides,
  };
}

function textChars(text: string): PdfTextChar[] {
  return Array.from(text).map((symbol, index) => ({
    unicode: symbol.codePointAt(0)!,
    x: 10 + index * 6,
    y: 40,
    w: 6,
    h: 12,
    size: 12,
    dir: 0,
  }));
}

function selectTextRange(span: HTMLElement, start: number, end: number): void {
  const textNode = span.firstChild!;
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

function renderViewer({
  renderer = fakeRenderer({pageCount: 3}),
  loadBytes = emptyBytes,
  initialPage,
  onClose = vi.fn(),
  onPageChange,
  onError,
  onSelectionChange,
  annotations,
  canAnnotate,
  onCreateThread,
  onOpenThread,
  threads = [],
  viewerSource = source,
}: {
  renderer?: PdfRenderer;
  loadBytes?: (signal: AbortSignal) => Promise<ArrayBuffer | Blob>;
  initialPage?: number;
  onClose?: () => void;
  onPageChange?: (page: number) => void;
  onError?: (error: Error) => void;
  onSelectionChange?: (selection: PdfTextSelection | null) => void;
  annotations?: PdfAnnotationsAdapter;
  canAnnotate?: boolean;
  onCreateThread?: PdfViewerProps['onCreateThread'];
  onOpenThread?: PdfViewerProps['onOpenThread'];
  threads?: PdfCommentThread[];
  viewerSource?: PdfViewerSource;
}): ReturnType<typeof render> {
  return render(
    <PdfViewer
      annotations={annotations}
      canAnnotate={canAnnotate}
      initialPage={initialPage}
      loadBytes={loadBytes}
      onClose={onClose}
      onCreateThread={onCreateThread}
      onError={onError}
      onOpenThread={onOpenThread}
      onPageChange={onPageChange}
      onSelectionChange={onSelectionChange}
      renderer={renderer}
      source={viewerSource}
      threads={threads}
    />,
  );
}

describe('PdfViewer', () => {
  it('opens, reports page count, and closes on Escape', async () => {
    const renderer = fakeRenderer({pageCount: 3});
    const onClose = vi.fn();
    render(
      <PdfViewer
        loadBytes={async () => new ArrayBuffer(0)}
        onClose={onClose}
        renderer={renderer}
        source={{assetId: 'a', title: 'Doc', pageCount: 3}}
      />,
    );
    expect(await screen.findByText('1 / 3')).toBeTruthy();
    fireEvent.keyDown(document, {key: 'Escape'});
    expect(onClose).toHaveBeenCalled();
  });

  it('renders an accessible modal dialog while the bytes load', () => {
    const loadBytes = vi.fn(() => new Promise<ArrayBuffer>(() => {}));
    render(
      <PdfViewer
        loadBytes={loadBytes}
        onClose={vi.fn()}
        renderer={fakeRenderer({pageCount: 1})}
        source={{assetId: 'a', title: 'Doc', pageCount: 1}}
      />,
    );

    const dialog = screen.getByRole('dialog', {name: 'PDF: Doc'});
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Loading PDF…');
    expect(loadBytes).toHaveBeenCalledWith(expect.any(AbortSignal));
    expect(
      screen
        .getByRole('button', {name: 'Previous page'})
        .hasAttribute('disabled'),
    ).toBe(true);
  });

  it('converts Blob bytes and hands them to the renderer', async () => {
    const renderer = fakeRenderer({pageCount: 2});
    const loadBytes = vi.fn(
      async () => new Blob(['%PDF-'], {type: 'application/pdf'}),
    );
    renderViewer({renderer, loadBytes});

    expect(await screen.findByText('1 / 2')).toBeTruthy();
    const open = vi.mocked(renderer.open);
    expect(open).toHaveBeenCalledTimes(1);
    const bytes = open.mock.calls[0]?.[0];
    expect(bytes).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(bytes))).toEqual([37, 80, 68, 70, 45]);
    expect(loadBytes).toHaveBeenCalledWith(expect.any(AbortSignal));
  });

  it('aborts byte loading when unmounted before the bytes arrive', () => {
    const signals: AbortSignal[] = [];
    const loadBytes = vi.fn(
      (signal: AbortSignal) =>
        new Promise<ArrayBuffer>(() => {
          signals.push(signal);
        }),
    );
    const {unmount} = renderViewer({loadBytes});

    expect(signals).toHaveLength(1);
    unmount();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('does not open the document when unmounted before the bytes arrive', async () => {
    const renderer = fakeRenderer({pageCount: 2});
    let resolveBytes!: (bytes: ArrayBuffer) => void;
    const loadBytes = () =>
      new Promise<ArrayBuffer>((resolve) => {
        resolveBytes = resolve;
      });
    const {unmount} = renderViewer({renderer, loadBytes});

    unmount();
    resolveBytes(new ArrayBuffer(0));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(renderer.open).not.toHaveBeenCalled();
    expect(renderer.handle.close).not.toHaveBeenCalled();
  });

  it('closes the document handle on unmount', async () => {
    const renderer = fakeRenderer({pageCount: 2});
    const {unmount} = renderViewer({renderer});

    expect(await screen.findByText('1 / 2')).toBeTruthy();
    expect(renderer.handle.close).not.toHaveBeenCalled();
    unmount();
    expect(renderer.handle.close).toHaveBeenCalledTimes(1);
  });

  it('closes the document handle when the page count fails', async () => {
    const onError = vi.fn();
    const renderer = fakeRenderer({pageCount: 3});
    vi.mocked(renderer.handle.pageCount).mockImplementationOnce(() => {
      throw new Error('page count unavailable');
    });
    const {unmount} = renderViewer({renderer, onError});

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The PDF failed to open.');
    expect(alert.textContent).toContain('page count unavailable');
    expect((onError.mock.calls[0]?.[0] as PdfViewerError).code).toBe('open');
    // The handle never reached the unmount cleanup, so the failure path
    // itself must close it — exactly once.
    expect(renderer.handle.close).toHaveBeenCalledTimes(1);

    unmount();
    expect(renderer.handle.close).toHaveBeenCalledTimes(1);
  });

  it('shows a typed error state and reports it when opening fails', async () => {
    const onClose = vi.fn();
    const onError = vi.fn();
    const renderer = fakeRenderer({pageCount: 3});
    vi.mocked(renderer.open).mockRejectedValueOnce(
      new Error('document is encrypted'),
    );
    renderViewer({renderer, onClose, onError});

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The PDF failed to open.');
    expect(alert.textContent).toContain('document is encrypted');
    expect(onError).toHaveBeenCalledTimes(1);
    const reported = onError.mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(PdfViewerError);
    expect((reported as PdfViewerError).code).toBe('open');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('classifies byte-loading failures as load errors', async () => {
    const onError = vi.fn();
    const loadBytes = vi.fn(async () => {
      throw new Error('network offline');
    });
    renderViewer({loadBytes, onError});

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The PDF failed to load.');
    expect(alert.textContent).toContain('network offline');
    expect((onError.mock.calls[0]?.[0] as PdfViewerError).code).toBe('load');
  });

  it('requires an injected renderer and reports the no-renderer error', async () => {
    const loadBytes = vi.fn(async () => new ArrayBuffer(0));
    const onError = vi.fn();
    render(
      <PdfViewer
        loadBytes={loadBytes}
        onClose={vi.fn()}
        onError={onError}
        source={{assetId: 'a', title: 'Doc', pageCount: 3}}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'A PDF renderer is required to display this document.',
    );
    expect((onError.mock.calls[0]?.[0] as PdfViewerError).code).toBe(
      'no-renderer',
    );
    expect(loadBytes).not.toHaveBeenCalled();
  });

  it('shows the empty state for a document with no pages', async () => {
    const renderer = fakeRenderer({pageCount: 0});
    renderViewer({renderer});

    expect(
      await screen.findByText('This document has no pages.'),
    ).toBeTruthy();
    expect(renderer.handle.close).toHaveBeenCalledTimes(1);
  });

  it('locks the host page scroll while the modal is open', async () => {
    const originalOverflow = document.body.style.overflow;
    const view = renderViewer({});
    await screen.findByText('1 / 3');
    expect(document.body.style.overflow).toBe('hidden');

    view.unmount();
    expect(document.body.style.overflow).toBe(originalOverflow);
  });

  it('navigates pages, disables at the ends, and reports changes', async () => {
    const onPageChange = vi.fn();
    renderViewer({initialPage: 2, onPageChange});

    expect(await screen.findByText('2 / 3')).toBeTruthy();
    const previous = screen.getByRole('button', {name: 'Previous page'});
    const next = screen.getByRole('button', {name: 'Next page'});

    fireEvent.click(previous);
    expect(screen.getByText('1 / 3')).toBeTruthy();
    expect(onPageChange).toHaveBeenCalledTimes(1);
    expect(onPageChange).toHaveBeenCalledWith(1);
    expect(previous.hasAttribute('disabled')).toBe(true);

    fireEvent.click(next);
    fireEvent.click(next);
    expect(screen.getByText('3 / 3')).toBeTruthy();
    expect(next.hasAttribute('disabled')).toBe(true);
    expect(onPageChange).toHaveBeenCalledTimes(3);
    expect(onPageChange).toHaveBeenLastCalledWith(3);
  });

  it('tracks the page under the viewport while the reader scrolls', async () => {
    const onPageChange = vi.fn();
    renderViewer({onPageChange});
    await screen.findByText('1 / 3');
    // The camera is created by the pages effect; pan before it lands is a no-op.
    await waitFor(() =>
      expect(document.querySelector('[data-page="1"]')).not.toBeNull(),
    );

    const stage = document.querySelector('.lce-pdf-stage') as HTMLDivElement;
    stage.setPointerCapture = vi.fn();
    fireEvent.pointerDown(stage, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(stage, {
      pointerId: 1,
      clientX: 0,
      clientY: -700,
    });
    fireEvent.pointerUp(stage, {pointerId: 1, clientX: 0, clientY: -700});

    expect(await screen.findByText('2 / 3')).toBeTruthy();
    expect(onPageChange).toHaveBeenLastCalledWith(2);
  });

  it('lists every thread in the document and jumps to the clicked comment', async () => {
    const annotations = fakeAnnotations([
      seedAnnotation({id: 'annotation-1', page: 0}),
      seedAnnotation({id: 'annotation-2', page: 1}),
    ]);
    const threads = [
      seedThread({
        id: 'thread-1',
        body: 'First page note',
        anchor: {
          kind: 'pdf',
          assetId: source.assetId,
          annotationId: 'annotation-1',
          page: 0,
        },
      }),
      seedThread({
        id: 'thread-2',
        body: 'Second page note',
        anchor: {
          kind: 'pdf',
          assetId: source.assetId,
          annotationId: 'annotation-2',
          page: 1,
        },
      }),
    ];
    const onOpenThread = vi.fn();
    renderViewer({annotations, canAnnotate: true, onOpenThread, threads});

    const list = await screen.findByLabelText('All comments');
    expect(list.textContent).toContain('First page note');
    expect(list.textContent).toContain('Second page note');

    fireEvent.click(
      screen.getByRole('button', {name: /Page 2.*Second page note/i}),
    );

    expect(await screen.findByText('2 / 3')).toBeTruthy();
    expect(onOpenThread).toHaveBeenCalledWith('thread-2');
    expect(
      document.querySelector('[data-pdf-thread-panel="thread-2"]'),
    ).not.toBeNull();
    expect(
      document.querySelector(
        '[data-pdf-thread-pin][data-active="true"]',
      ),
    ).not.toBeNull();
    // The selected thread is in the detail block, not repeated in the list.
    expect(screen.getByLabelText('All comments').textContent).not.toContain(
      'Second page note',
    );
  });

  it('hides the comments rail from the toolbar and reopens it from a pin', async () => {
    const annotations = fakeAnnotations([seedAnnotation({id: 'annotation-1'})]);
    const threads = [seedThread({id: 'thread-1', body: 'Review note'})];
    renderViewer({annotations, canAnnotate: true, threads});

    expect(await screen.findByLabelText('All comments')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Toggle comments'}));
    expect(screen.queryByLabelText('All comments')).toBeNull();

    fireEvent.click(document.querySelector('[data-pdf-thread-pin]')!);
    expect(await screen.findByLabelText('All comments')).toBeTruthy();
    expect(document.querySelector('[data-pdf-thread-panel="thread-1"]')).not.toBeNull();
  });

  it('hides resolved comments from the document list on request', async () => {
    const annotations = fakeAnnotations([
      seedAnnotation({id: 'annotation-1', page: 0}),
      seedAnnotation({id: 'annotation-2', page: 0}),
    ]);
    const threads = [
      seedThread({id: 'thread-1', body: 'Open note'}),
      seedThread({
        id: 'thread-2',
        body: 'Resolved note',
        resolved: true,
        anchor: {
          kind: 'pdf',
          assetId: source.assetId,
          annotationId: 'annotation-2',
          page: 0,
        },
      }),
    ];
    renderViewer({annotations, canAnnotate: true, threads});

    const list = await screen.findByLabelText('All comments');
    expect(list.textContent).toContain('Resolved note');

    fireEvent.click(screen.getByLabelText('Hide resolved comments'));
    expect(list.textContent).not.toContain('Resolved note');
    expect(list.textContent).toContain('Open note');
  });

  it('jumps to the page of a thread whose annotation was deleted', async () => {
    const annotations = fakeAnnotations();
    const threads = [
      seedThread({
        id: 'orphan-1',
        body: 'Orphaned note',
        anchor: {
          kind: 'pdf',
          assetId: source.assetId,
          annotationId: 'deleted-annotation',
          page: 1,
        },
      }),
    ];
    const onOpenThread = vi.fn();
    renderViewer({annotations, canAnnotate: true, onOpenThread, threads});

    fireEvent.click(
      await screen.findByRole('button', {name: /Page 2.*Orphaned note/i}),
    );

    expect(await screen.findByText('2 / 3')).toBeTruthy();
    expect(onOpenThread).toHaveBeenCalledWith('orphan-1');
    expect(
      await screen.findByText(/annotation was deleted/i),
    ).toBeTruthy();
  });

  it('clamps the initial page to the document length', async () => {
    const onPageChange = vi.fn();
    renderViewer({initialPage: 99, onPageChange});

    expect(await screen.findByText('3 / 3')).toBeTruthy();
    expect(onPageChange).not.toHaveBeenCalled();
  });

  it('closes on a backdrop click but not on a panel click', async () => {
    const onClose = vi.fn();
    renderViewer({onClose});

    await screen.findByText('1 / 3');
    fireEvent.click(screen.getByRole('button', {name: 'Next page'}));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', {name: 'Close PDF'}));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('traps Tab focus inside the dialog and starts on the close button', async () => {
    // Open at page 2 so both navigation buttons are enabled and therefore
    // part of the focus order, like the lightbox trap this viewer follows.
    renderViewer({initialPage: 2});

    expect(await screen.findByText('2 / 3')).toBeTruthy();
    const close = screen.getByRole('button', {name: 'Close PDF'});
    await waitFor(() => {
      expect(document.activeElement).toBe(close);
    });

    fireEvent.keyDown(close, {key: 'Tab'});
    expect(document.activeElement).toBe(
      screen.getByRole('button', {name: 'Previous page'}),
    );

    fireEvent.keyDown(screen.getByRole('button', {name: 'Previous page'}), {
      key: 'Tab',
      shiftKey: true,
    });
    expect(document.activeElement).toBe(close);
  });

  it('mounts a buffered page but only rasterizes the visible one', async () => {
    const renderer = fakeRenderer({pageCount: 2});
    renderViewer({renderer});

    expect(await screen.findByText('1 / 2')).toBeTruthy();
    await waitFor(() => {
      expect(document.querySelectorAll('canvas[data-pdf-tile]')).toHaveLength(4);
    });
    expect(renderer.handle.renderTile).toHaveBeenCalledTimes(4);
    expect(
      vi.mocked(renderer.handle.renderTile).mock.calls.every(
        ([pageIndex]) => pageIndex === 0,
      ),
    ).toBe(true);
    // One viewport of slack is mounted so a fast scroll never reveals grey
    // between pages; the buffered page has no tiles until it enters view.
    expect(document.querySelector('[data-page="2"]')).not.toBeNull();
    expect(
      document.querySelector('[data-page="2"] canvas[data-pdf-tile]'),
    ).toBeNull();

    const world = document.querySelector('.lce-pdf-transform');
    const page = document.querySelector('[data-page="1"]');
    expect(world).not.toBeNull();
    expect(page?.parentElement).toBe(world);
    for (const layer of ['canvas', 'text', 'annotation']) {
      expect(page?.querySelector(`.lce-pdf-${layer}-layer`)).not.toBeNull();
    }
  });

  it('releases buffers for pages that leave the mounted window', async () => {
    const renderer = fakeRenderer({pageCount: 3});
    const firstPageBuffers: ImageBitmap[] = [];
    vi.mocked(renderer.handle.renderTile).mockImplementation(
      async (pageIndex, clip, scale) => {
        const buffer = {
          width: Math.max(1, Math.round(clip.w * scale)),
          height: Math.max(1, Math.round(clip.h * scale)),
          close: vi.fn(),
        } as unknown as ImageBitmap;
        if (pageIndex === 0) firstPageBuffers.push(buffer);
        return buffer;
      },
    );
    renderViewer({renderer});
    await waitFor(() => expect(firstPageBuffers).toHaveLength(4));

    fireEvent.click(screen.getByRole('button', {name: 'Next page'}));
    await waitFor(() => {
      expect(document.querySelectorAll('[data-page="2"] canvas')).toHaveLength(4);
    });
    // Page 1 is still inside the one-viewport mount buffer.
    expect(document.querySelector('[data-page="1"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', {name: 'Next page'}));
    await waitFor(() => {
      expect(document.querySelectorAll('[data-page="3"] canvas')).toHaveLength(4);
    });
    expect(document.querySelector('[data-page="1"]')).toBeNull();
    for (const buffer of firstPageBuffers) {
      expect(buffer.close).toHaveBeenCalledTimes(1);
    }
  });

  it('deduplicates an in-flight tile when settle repeats', async () => {
    const renderer = fakeRenderer({pageCount: 1});
    let resolveTile!: (buffer: ImageBitmap) => void;
    const pending = new Promise<ImageBitmap>((resolve) => {
      resolveTile = resolve;
    });
    vi.mocked(renderer.handle.renderTile).mockImplementationOnce(() => pending);
    const fixedTopologySource = {
      ...source,
      pageCount: 1,
      metadata: {
        pageCount: 1,
        mediaBox: {x: 0, y: 0, w: 612, h: 792},
        cropBox: {x: 0, y: 0, w: 612, h: 792},
        rotation: 0,
        userUnit: 1,
        topology: {kind: 'tiles', tileSize: 512},
      },
    } as PdfViewerSource;
    const view = renderViewer({renderer, viewerSource: fixedTopologySource});
    await waitFor(() => expect(renderer.handle.renderTile).toHaveBeenCalledTimes(1));
    const stage = document.querySelector('.lce-pdf-stage') as HTMLDivElement;
    stage.setPointerCapture = vi.fn();

    fireEvent.pointerDown(stage, {
      button: 0,
      pointerId: 1,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerUp(stage, {pointerId: 1, clientX: 0, clientY: 0});
    await act(async () => {
      await Promise.resolve();
    });
    expect(renderer.handle.renderTile).toHaveBeenCalledTimes(1);

    const buffer = {
      width: 512,
      height: 512,
      close: vi.fn(),
    } as unknown as ImageBitmap;
    resolveTile(buffer);
    await waitFor(() => {
      expect(document.querySelectorAll('canvas[data-pdf-tile]')).toHaveLength(4);
    });
    expect(buffer.close).not.toHaveBeenCalled();
    view.unmount();
    expect(buffer.close).toHaveBeenCalledTimes(1);
  });

  it('switches a measured slow 512px tile to 256px without interaction', async () => {
    const renderer = fakeRenderer({pageCount: 1});
    vi.mocked(renderer.handle.renderTile).mockImplementationOnce(
      async (_pageIndex, clip, scale) => {
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        return {
          width: Math.round(clip.w * scale),
          height: Math.round(clip.h * scale),
          close: vi.fn(),
        } as unknown as ImageBitmap;
      },
    );
    renderViewer({renderer});

    await waitFor(() => {
      expect(
        vi.mocked(renderer.handle.renderTile).mock.calls.some(
          ([, clip]) => clip.w === 256,
        ),
      ).toBe(true);
    });
    await waitFor(() => {
      expect(document.querySelectorAll('canvas[data-pdf-tile]')).toHaveLength(9);
    });
    expect(renderer.handle.renderTile).toHaveBeenCalledTimes(10);
    expect(renderer.handle.renderTile).toHaveBeenNthCalledWith(
      2,
      0,
      {x: 256, y: 280, w: 256, h: 256},
      1,
      0,
    );
  });

  it('honors a topology hint with one full-page render and client slicing', async () => {
    const renderer = fakeRenderer({pageCount: 1});
    const hintedSource = {
      ...source,
      pageCount: 1,
      metadata: {
        pageCount: 1,
        mediaBox: {x: 0, y: 0, w: 612, h: 792},
        cropBox: {x: 0, y: 0, w: 612, h: 792},
        rotation: 0,
        userUnit: 1,
        topology: {kind: 'full-page-slice'},
      },
    } as PdfViewerSource;
    const {unmount} = render(
      <PdfViewer
        loadBytes={emptyBytes}
        onClose={vi.fn()}
        renderer={renderer}
        source={hintedSource}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector('canvas[data-pdf-slice]')).not.toBeNull();
    });
    expect(renderer.handle.renderTile).toHaveBeenCalledTimes(1);
    expect(renderer.handle.renderTile).toHaveBeenCalledWith(
      0,
      {x: 0, y: 0, w: 612, h: 792},
      1,
      0,
    );
    const result = await vi.mocked(renderer.handle.renderTile).mock.results[0]
      ?.value;
    unmount();
    expect(result.close).toHaveBeenCalledTimes(1);
  });

  it('builds selectable text spans and navigates find matches across pages', async () => {
    const renderer = fakeRenderer({pageCount: 2});
    vi.mocked(renderer.handle.textPage).mockImplementation(async (pageIndex) =>
      textChars(pageIndex === 0 ? 'Hello hello' : 'HELLO'),
    );
    renderViewer({renderer});

    expect(await screen.findByText('Hello hello')).toBeTruthy();
    await waitFor(() => {
      expect(renderer.handle.textPage).toHaveBeenCalledTimes(2);
    });
    const firstSpan = document.querySelector<HTMLElement>(
      '[data-page="1"] .lce-pdf-text-layer span',
    );
    expect(firstSpan?.dataset.charIndex).toBe('0');
    expect(firstSpan?.style.color).toBe('transparent');
    expect(firstSpan?.style.userSelect).toBe('text');
    expect(firstSpan?.style.pointerEvents).toBe('auto');
    const canvasLayer = document.querySelector<HTMLElement>(
      '[data-page="1"] .lce-pdf-canvas-layer',
    );
    const textLayer = document.querySelector<HTMLElement>(
      '[data-page="1"] .lce-pdf-text-layer',
    );
    expect(Number(textLayer?.style.zIndex)).toBeGreaterThan(
      Number(canvasLayer?.style.zIndex || 0),
    );

    fireEvent.change(screen.getByRole('textbox', {name: 'Find in PDF'}), {
      target: {value: 'hello'},
    });
    expect(screen.getByLabelText('Find results').textContent).toBe('1 / 3');

    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    expect(screen.getByLabelText('Find results').textContent).toBe('2 / 3');
    expect(screen.getByText('1 / 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', {name: 'Next match'}));
    expect(screen.getByLabelText('Find results').textContent).toBe('3 / 3');
    expect(await screen.findByText('2 / 2')).toBeTruthy();
    expect(await screen.findByText('HELLO')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', {name: 'Previous match'}));
    expect(screen.getByLabelText('Find results').textContent).toBe('2 / 3');
    expect(await screen.findByText('1 / 2')).toBeTruthy();
  });

  it('reports deduped partial native selections through the callback', async () => {
    const renderer = fakeRenderer({pageCount: 1});
    vi.mocked(renderer.handle.textPage).mockResolvedValue(textChars('Hello'));
    const onSelectionChange = vi.fn();
    renderViewer({renderer, onSelectionChange});

    const span = await screen.findByText('Hello');
    const textNode = span.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 1);
    range.setEnd(textNode, 4);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const stage = span.closest<HTMLElement>('.lce-pdf-stage')!;
    expect(readSelectionRange(stage)).toEqual({page: 0, start: 1, end: 4});
    fireEvent.mouseUp(span);

    expect(onSelectionChange).toHaveBeenCalledTimes(1);
    expect(onSelectionChange).toHaveBeenLastCalledWith({
      page: 0,
      start: 1,
      end: 4,
    });

    fireEvent.keyUp(span, {key: 'Shift'});
    expect(onSelectionChange).toHaveBeenCalledTimes(1);

    selection.removeAllRanges();
    fireEvent(document, new Event('selectionchange'));
    expect(onSelectionChange).toHaveBeenCalledTimes(2);
    expect(onSelectionChange).toHaveBeenLastCalledWith(null);
  });

  it('bounds text extraction and publishes the current page before the rest', async () => {
    const renderer = fakeRenderer({pageCount: 8});
    let active = 0;
    let maximumActive = 0;
    const pending = new Map<number, () => void>();
    vi.mocked(renderer.handle.textPage).mockImplementation(
      (pageIndex) =>
        new Promise<PdfTextChar[]>((resolve) => {
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          pending.set(pageIndex, () => {
            active -= 1;
            pending.delete(pageIndex);
            resolve(textChars(`Page ${pageIndex + 1}`));
          });
        }),
    );
    renderViewer({renderer, initialPage: 2});

    await waitFor(() => {
      expect(renderer.handle.textPage).toHaveBeenCalledTimes(4);
    });
    expect(maximumActive).toBe(4);
    expect(vi.mocked(renderer.handle.textPage).mock.calls[0]?.[0]).toBe(1);

    await act(async () => {
      pending.get(0)?.();
      await Promise.resolve();
    });
    expect(screen.queryByText('Page 2')).toBeNull();

    await act(async () => {
      pending.get(1)?.();
      await Promise.resolve();
    });
    expect(await screen.findByText('Page 2')).toBeTruthy();
    expect(maximumActive).toBeLessThanOrEqual(4);
  });

  it('places a pin where the reader clicks on the page', async () => {
    const annotations = fakeAnnotations();
    renderViewer({annotations, canAnnotate: true});
    await waitFor(() => expect(document.querySelector('[data-page="1"]')).not.toBeNull());

    const pinTool = screen.getByRole('button', {name: 'Pin'});
    fireEvent.click(pinTool);
    expect(screen.getByText(/Click the page to place a pin/)).toBeTruthy();

    const stage = document.querySelector('.lce-pdf-stage')!;
    fireEvent.click(stage, {clientX: 200, clientY: 300});

    await waitFor(() => expect(annotations.create).toHaveBeenCalledTimes(1));
    expect(annotations.create).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId: source.assetId,
        page: 0,
        kind: 'pin',
        geometry: {rect: {x: 100, y: 486, w: 12, h: 12}},
      }),
    );
    expect(screen.queryByText(/Click the page to place a pin/)).toBeNull();
  });

  it('moves a pin by dragging it and persists the new rect', async () => {
    const annotations = fakeAnnotations([seedAnnotation()]);
    renderViewer({annotations, canAnnotate: true});
    const pin = await waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>(
        '[data-pdf-annotation-pin]',
      );
      expect(element).not.toBeNull();
      return element!;
    });

    fireEvent.pointerDown(pin, {pointerId: 1, clientX: 100, clientY: 100, button: 0});
    fireEvent.pointerMove(pin, {pointerId: 1, clientX: 200, clientY: 150});
    fireEvent.pointerUp(pin, {pointerId: 1, clientX: 200, clientY: 150});

    await waitFor(() => expect(annotations.update).toHaveBeenCalledTimes(1));
    expect(annotations.update).toHaveBeenCalledWith('annotation-1', {
      geometry: {rect: {x: 200, y: 50, w: 12, h: 12}},
    });
  });

  it('asks for the pin comment instead of inventing one', async () => {
    const annotations = fakeAnnotations();
    const onCreateThread = vi.fn(async () => ({}) as PdfCommentThread);
    renderViewer({annotations, canAnnotate: true, onCreateThread});
    await waitFor(() => expect(document.querySelector('[data-page="1"]')).not.toBeNull());

    fireEvent.click(screen.getByRole('button', {name: 'Pin'}));
    fireEvent.click(document.querySelector('.lce-pdf-stage')!, {
      clientX: 306,
      clientY: 396,
    });
    await waitFor(() => expect(annotations.create).toHaveBeenCalledTimes(1));
    expect(onCreateThread).not.toHaveBeenCalled();

    const comment = await screen.findByLabelText('Comment on this pin');
    fireEvent.change(comment, {target: {value: 'Move this callout up'}});
    fireEvent.click(screen.getByRole('button', {name: 'Add comment'}));

    await waitFor(() => expect(onCreateThread).toHaveBeenCalledTimes(1));
    expect(onCreateThread).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'Move this callout up',
        page: 0,
        quote: '',
      }),
    );
  });

  it('reopens the composer when the reader clicks a pin that has no comment', async () => {
    const annotations = fakeAnnotations([seedAnnotation({quote: ''})]);
    const onCreateThread = vi.fn(async () => ({}) as PdfCommentThread);
    renderViewer({annotations, canAnnotate: true, onCreateThread});
    const pin = await waitFor(() => {
      const element = document.querySelector<HTMLButtonElement>(
        '[data-pdf-annotation-pin]',
      );
      expect(element).not.toBeNull();
      return element!;
    });

    fireEvent.click(pin);
    const comment = await screen.findByLabelText('Comment on this pin');
    fireEvent.change(comment, {target: {value: 'Comment written later'}});
    fireEvent.click(screen.getByRole('button', {name: 'Add comment'}));

    await waitFor(() => expect(onCreateThread).toHaveBeenCalledTimes(1));
    expect(onCreateThread).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'Comment written later',
        page: 0,
        quote: '',
      }),
    );
  });

  it('cancels pin placement with Escape without closing the viewer', async () => {
    const annotations = fakeAnnotations();
    renderViewer({annotations, canAnnotate: true});
    await waitFor(() => expect(document.querySelector('[data-page="1"]')).not.toBeNull());

    fireEvent.click(screen.getByRole('button', {name: 'Pin'}));
    expect(screen.getByText(/Click the page to place a pin/)).toBeTruthy();
    fireEvent.keyDown(document, {key: 'Escape'});

    expect(screen.queryByText(/Click the page to place a pin/)).toBeNull();
    expect(screen.getByRole('dialog', {name: 'PDF: Doc'})).toBeTruthy();
    expect(annotations.create).not.toHaveBeenCalled();
  });

  it('lists annotations read-only and hides every mutation tool without permission', async () => {
    const annotations = fakeAnnotations([seedAnnotation()]);
    renderViewer({annotations});

    await waitFor(() => {
      expect(document.querySelector('[data-annotation-id="annotation-1"]')).not.toBeNull();
    });
    expect(annotations.list).toHaveBeenCalledWith(source.assetId, expect.any(AbortSignal));
    for (const name of ['Highlight', 'Underline', 'Strikeout', 'Pin']) {
      expect(screen.queryByRole('button', {name})).toBeNull();
    }

    fireEvent.click(document.querySelector('[data-pdf-annotation-pin]')!);
    expect(screen.queryByRole('button', {name: 'Delete annotation'})).toBeNull();
  });

  it('hides mutation tools when no annotation adapter is supplied', async () => {
    renderViewer({canAnnotate: true});
    expect(await screen.findByText('1 / 3')).toBeTruthy();
    for (const name of ['Highlight', 'Underline', 'Strikeout', 'Pin']) {
      expect(screen.queryByRole('button', {name})).toBeNull();
    }
  });

  it('creates a highlight from the current native selection and quoted text', async () => {
    const annotations = fakeAnnotations();
    const renderer = fakeRenderer({pageCount: 1});
    vi.mocked(renderer.handle.textPage).mockResolvedValue(textChars('Hello'));
    renderViewer({annotations, canAnnotate: true, renderer});

    const span = await screen.findByText('Hello');
    selectTextRange(span, 1, 4);
    fireEvent.mouseUp(span);
    fireEvent.click(screen.getByRole('button', {name: 'Highlight'}));

    await waitFor(() => expect(annotations.create).toHaveBeenCalledTimes(1));
    expect(annotations.create).toHaveBeenCalledWith({
      assetId: source.assetId,
      page: 0,
      kind: 'highlight',
      geometry: {quads: [{x: 16, y: 40, w: 18, h: 12}]},
      quote: 'ell',
      style: {},
      authorId: '',
    });
    await waitFor(() => {
      expect(document.querySelectorAll('[data-pdf-annotation-quad]')).toHaveLength(1);
    });
  });

  it('asks for a corrected quote when the PDF text layer has unreadable glyphs', async () => {
    const annotations = fakeAnnotations();
    const renderer = fakeRenderer({pageCount: 1});
    vi.mocked(renderer.handle.textPage).mockResolvedValue(
      textChars('A\ufffdB'),
    );
    const onCreateThread = vi.fn(async () => ({}) as PdfCommentThread);
    renderViewer({annotations, canAnnotate: true, renderer, onCreateThread});

    const span = await screen.findByText('A\ufffdB');
    selectTextRange(span, 0, 3);
    fireEvent.mouseUp(span);
    fireEvent.click(screen.getByRole('button', {name: 'Highlight'}));

    expect(annotations.create).not.toHaveBeenCalled();
    const quote = await screen.findByLabelText('Corrected quote');
    expect((quote as HTMLTextAreaElement).value).toBe('A\ufffdB');
    fireEvent.change(quote, {target: {value: 'AB'}});
    fireEvent.click(screen.getByRole('button', {name: 'Save comment'}));

    await waitFor(() => expect(annotations.create).toHaveBeenCalledTimes(1));
    expect(annotations.create).toHaveBeenCalledWith(
      expect.objectContaining({kind: 'highlight', quote: 'AB'}),
    );
    await waitFor(() =>
      expect(onCreateThread).toHaveBeenCalledWith(
        expect.objectContaining({quote: 'AB'}),
      ),
    );
  });

  it('shows a warning on a saved quote that still has unreadable glyphs', async () => {
    const annotations = fakeAnnotations([
      seedAnnotation({kind: 'highlight', quote: 'A\ufffdB'}),
    ]);
    renderViewer({
      annotations,
      canAnnotate: true,
      threads: [seedThread({quote: 'A\ufffdB'})],
    });

    fireEvent.click(
      await screen.findByRole('button', {name: /Page 1, comment \d+, Ada/}),
    );
    expect(
      await screen.findByText(/still contains unreadable glyphs/),
    ).toBeTruthy();
  });

  it('creates a small pin at the pointed position without a text selection', async () => {
    const annotations = fakeAnnotations();
    renderViewer({
      annotations,
      canAnnotate: true,
      renderer: fakeRenderer({pageCount: 1}),
    });

    expect(await screen.findByText('1 / 1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', {name: 'Pin'}));
    expect(screen.getByText(/Click the page to place a pin/)).toBeTruthy();
    fireEvent.click(document.querySelector('.lce-pdf-stage')!, {
      clientX: 306,
      clientY: 396,
    });

    await waitFor(() => expect(annotations.create).toHaveBeenCalledTimes(1));
    expect(annotations.create).toHaveBeenCalledWith({
      assetId: source.assetId,
      page: 0,
      kind: 'pin',
      geometry: {rect: {x: 206, y: 390, w: 12, h: 12}},
      quote: '',
      style: {},
      authorId: '',
    });
    await waitFor(() => {
      expect(document.querySelector('[data-pdf-annotation-pin]')).not.toBeNull();
    });
  });

  it('anchors a pin at the selection start when text is selected', async () => {
    const annotations = fakeAnnotations();
    const renderer = fakeRenderer({pageCount: 1});
    vi.mocked(renderer.handle.textPage).mockResolvedValue(textChars('Hello'));
    renderViewer({annotations, canAnnotate: true, renderer});

    const span = await screen.findByText('Hello');
    selectTextRange(span, 1, 4);
    fireEvent.mouseUp(span);
    fireEvent.click(screen.getByRole('button', {name: 'Pin'}));

    await waitFor(() => expect(annotations.create).toHaveBeenCalledTimes(1));
    expect(annotations.create).toHaveBeenCalledWith({
      assetId: source.assetId,
      page: 0,
      kind: 'pin',
      geometry: {rect: {x: 16, y: 40, w: 12, h: 12}},
      quote: 'ell',
      style: {},
      authorId: '',
    });
  });

  it('deletes only the active annotation and retains every other mark', async () => {
    const annotations = fakeAnnotations([
      seedAnnotation(),
      seedAnnotation({id: 'annotation-2'}),
      seedAnnotation({id: 'annotation-other-page', page: 1}),
    ]);
    renderViewer({annotations, canAnnotate: true});

    const secondPin = await waitFor(() => {
      const element = document.querySelector('[data-annotation-id="annotation-2"]');
      expect(element).not.toBeNull();
      return element!;
    });
    fireEvent.click(secondPin);
    fireEvent.click(screen.getByRole('button', {name: 'Delete annotation'}));

    await waitFor(() => {
      expect(document.querySelector('[data-annotation-id="annotation-2"]')).toBeNull();
    });
    expect(annotations.delete).toHaveBeenCalledTimes(1);
    expect(annotations.delete).toHaveBeenCalledWith('annotation-2');
    expect(document.querySelector('[data-annotation-id="annotation-1"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', {name: 'Next page'}));
    expect(await screen.findByText('2 / 3')).toBeTruthy();
    await waitFor(() => {
      expect(
        document.querySelector('[data-annotation-id="annotation-other-page"]'),
      ).not.toBeNull();
    });
    // Page 1 stays mounted inside the buffered window, so its mark is still in
    // the DOM while the reader is on page 2.
    expect(document.querySelector('[data-annotation-id="annotation-1"]')).not.toBeNull();
    expect((await annotations.store.list(source.assetId)).map(({id}) => id).sort()).toEqual([
      'annotation-1',
      'annotation-other-page',
    ]);
  });

  it('refreshes annotations when the adapter subscription emits', async () => {
    const annotations = fakeAnnotations();
    renderViewer({annotations});
    await waitFor(() => expect(annotations.subscribe).toHaveBeenCalledTimes(1));
    expect(annotations.list).toHaveBeenCalledTimes(1);

    let remote: PdfAnnotation | undefined;
    await act(async () => {
      remote = await annotations.store.create(
        seedAnnotation({id: 'remote-annotation'}),
      );
    });

    await waitFor(() => {
      expect(document.querySelector(`[data-annotation-id="${remote?.id}"]`)).not.toBeNull();
    });
    expect(annotations.list).toHaveBeenCalledTimes(2);
  });

  it('reports a typed create failure without leaving a ghost mark', async () => {
    const annotations = fakeAnnotations();
    vi.mocked(annotations.create).mockRejectedValueOnce(new Error('write denied'));
    const onError = vi.fn();
    const renderer = fakeRenderer({pageCount: 1});
    vi.mocked(renderer.handle.textPage).mockResolvedValue(textChars('Hello'));
    renderViewer({annotations, canAnnotate: true, onError, renderer});

    const span = await screen.findByText('Hello');
    selectTextRange(span, 0, 5);
    fireEvent.mouseUp(span);
    fireEvent.click(screen.getByRole('button', {name: 'Highlight'}));

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    const error = onError.mock.calls[0]?.[0] as Error & {operation?: string};
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PdfAnnotationViewerError');
    expect(error.operation).toBe('create');
    expect(error.cause).toBeInstanceOf(Error);
    expect(document.querySelectorAll('[data-pdf-annotation]')).toHaveLength(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('retains a mark and reports a typed error when deletion fails', async () => {
    const annotations = fakeAnnotations([seedAnnotation()]);
    vi.mocked(annotations.delete).mockRejectedValueOnce(new Error('delete denied'));
    const onError = vi.fn();
    renderViewer({annotations, canAnnotate: true, onError});

    const pin = await waitFor(() => {
      const element = document.querySelector('[data-annotation-id="annotation-1"]');
      expect(element).not.toBeNull();
      return element!;
    });
    fireEvent.click(pin);
    fireEvent.click(screen.getByRole('button', {name: 'Delete annotation'}));

    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    const error = onError.mock.calls[0]?.[0] as Error & {operation?: string};
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PdfAnnotationViewerError');
    expect(error.operation).toBe('delete');
    expect(error.cause).toBeInstanceOf(Error);
    expect(annotations.delete).toHaveBeenCalledWith('annotation-1');
    expect(document.querySelector('[data-annotation-id="annotation-1"]')).toBe(pin);
    expect(screen.getByRole('button', {name: 'Delete annotation'})).toBeTruthy();
  });

  it('tears down the previous asset subscription and discards stale marks on asset change', async () => {
    const initialSource = {...source, pageCount: 1};
    const nextSource = {...initialSource, assetId: 'asset-2', title: 'Other Doc'};
    const annotations = fakeAnnotations([
      seedAnnotation(),
      seedAnnotation({id: 'annotation-next-asset', assetId: nextSource.assetId}),
    ]);
    const unsubscribe = vi.fn();
    vi.mocked(annotations.subscribe).mockImplementation(
      (assetId, listener, signal) => {
        const dispose = annotations.store.subscribe!(assetId, listener, signal);
        return () => {
          if (assetId === initialSource.assetId) unsubscribe();
          dispose();
        };
      },
    );
    const renderer = fakeRenderer({pageCount: 1});
    const view = renderViewer({annotations, renderer, viewerSource: initialSource});

    await waitFor(() => {
      expect(document.querySelector('[data-annotation-id="annotation-1"]')).not.toBeNull();
    });
    await waitFor(() => expect(annotations.subscribe).toHaveBeenCalledTimes(1));
    const previousListSignal = annotations.list.mock.calls[0]?.[1];
    const previousSubscribeSignal = annotations.subscribe.mock.calls[0]?.[2];
    expect(previousListSignal?.aborted).toBe(false);
    expect(previousSubscribeSignal?.aborted).toBe(false);
    expect(unsubscribe).not.toHaveBeenCalled();

    view.rerender(
      <PdfViewer
        annotations={annotations}
        loadBytes={emptyBytes}
        onClose={vi.fn()}
        renderer={renderer}
        source={nextSource}
      />,
    );

    await waitFor(() => {
      expect(previousListSignal?.aborted).toBe(true);
      expect(previousSubscribeSignal?.aborted).toBe(true);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(annotations.list).toHaveBeenCalledWith(
        nextSource.assetId,
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => {
      expect(
        document.querySelector('[data-annotation-id="annotation-next-asset"]'),
      ).not.toBeNull();
    });
    expect(document.querySelector('[data-annotation-id="annotation-1"]')).toBeNull();
  });

  it('keeps marks in the shared world through a zoom settle', async () => {
    const annotations = fakeAnnotations([seedAnnotation()]);
    const renderer = fakeRenderer({pageCount: 2});
    renderViewer({
      annotations,
      renderer,
      viewerSource: {...source, pageCount: 2},
    });

    await waitFor(() => {
      expect(document.querySelector('[data-annotation-id="annotation-1"]')).not.toBeNull();
      expect(document.querySelectorAll('canvas[data-pdf-tile]')).toHaveLength(4);
    });
    const world = document.querySelector<HTMLElement>('.lce-pdf-transform')!;
    const pin = document.querySelector<HTMLElement>(
      '[data-annotation-id="annotation-1"]',
    )!;
    const initialCanvas = document.querySelector('canvas[data-pdf-tile]')!;
    expect(pin.closest('.lce-pdf-transform')).toBe(world);

    fireEvent.wheel(document.querySelector('.lce-pdf-stage')!, {
      ctrlKey: true,
      deltaY: -100,
      clientX: 40,
      clientY: 30,
    });
    await waitFor(() => {
      expect(world.style.transform).toContain('scale(');
      expect(document.querySelector('canvas[data-pdf-tile]')).not.toBe(initialCanvas);
    });
    expect(document.querySelector('[data-annotation-id="annotation-1"]')).toBe(pin);
    expect(world.contains(pin)).toBe(true);
  });

  it('aborts annotation listing and subscription on unmount', async () => {
    const annotations = fakeAnnotations();
    const view = renderViewer({annotations});
    await waitFor(() => expect(annotations.subscribe).toHaveBeenCalledTimes(1));

    const listSignal = annotations.list.mock.calls[0]?.[1];
    const subscribeSignal = annotations.subscribe.mock.calls[0]?.[2];
    view.unmount();

    expect(listSignal?.aborted).toBe(true);
    expect(subscribeSignal?.aborted).toBe(true);
  });

  it('exports the viewer contract from the package entry', () => {
    expect(entryPdfViewer).toBe(PdfViewer);
    expect(entryPdfViewerError).toBe(PdfViewerError);
  });
});
