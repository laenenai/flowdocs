// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {PdfViewer} from './PdfViewer';
import {
  memoryPdfAnnotations,
  type PdfAnnotation,
  type PdfAnnotationsAdapter,
} from './annotations';
import {
  pdfThreadNumbers,
  pdfThreadsForAsset,
  type PdfThreadLike,
} from './pdfThreads';
import type {PdfDocumentHandle, PdfRenderer} from './renderer';
import type {PdfCommentThread, PdfTextChar} from './types';

const source = {assetId: 'asset-1', title: 'Doc', pageCount: 1};
const emptyBytes = async () => new ArrayBuffer(0);

function fakeRenderer(): PdfRenderer {
  const handle: PdfDocumentHandle = {
    pageCount: vi.fn(() => 1),
    pageInfo: vi.fn(async () => ({
      cropBox: {x: 0, y: 0, w: 612, h: 792},
      heightPt: 792,
      mediaBox: {x: 0, y: 0, w: 612, h: 792},
      rotation: 0,
      userUnit: 1,
      widthPt: 612,
    })),
    renderTile: vi.fn(async (_page, clip, scale) =>
      ({
        width: Math.max(1, Math.round(clip.w * scale)),
        height: Math.max(1, Math.round(clip.h * scale)),
        close: vi.fn(),
      }) as unknown as ImageBitmap,
    ),
    textPage: vi.fn(async () => []),
    close: vi.fn(),
  };
  return {open: vi.fn(async () => handle)};
}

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
    quote: 'Quoted text',
    style: {},
    authorId: 'author-1',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

function threadReply(
  threadId: string,
  body: string,
): PdfCommentThread['replies'][number] {
  return {
    id: `${threadId}-reply`,
    threadId,
    body,
    author: {id: 'author-2', name: 'Grace'},
    createdAt: '2026-12-09T00:01:00.000Z',
  };
}

function pdfThread(overrides: Partial<PdfCommentThread> = {}): PdfCommentThread {
  return {
    id: 'thread-pdf',
    documentId: 'document-1',
    quote: 'Quoted text',
    body: 'Thread body',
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
    replies: [threadReply('thread-pdf', 'First reply')],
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
  const range = document.createRange();
  range.setStart(span.firstChild!, start);
  range.setEnd(span.firstChild!, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
}

type ViewerOptions = {
  annotations?: PdfAnnotationsAdapter;
  canAnnotate?: boolean;
  renderer?: PdfRenderer;
  threads?: PdfThreadLike[];
  onCreateThread?: (input: {
    annotationId: string;
    assetId: string;
    page: number;
    quote: string;
  }) => Promise<PdfCommentThread>;
  onDeleteThread?: (threadId: string) => Promise<unknown>;
  onError?: (error: Error) => void;
  onOpenThread?: (threadId: string) => void;
  onReplyThread?: (threadId: string, body: string) => Promise<unknown>;
  onResolveThread?: (threadId: string, resolved: boolean) => Promise<unknown>;
};

function renderViewer({
  annotations,
  canAnnotate = false,
  renderer = fakeRenderer(),
  threads = [],
  onCreateThread,
  onDeleteThread,
  onError,
  onOpenThread,
  onReplyThread,
  onResolveThread,
}: ViewerOptions = {}) {
  return render(
    <PdfViewer
      annotations={annotations}
      canAnnotate={canAnnotate}
      loadBytes={emptyBytes}
      onClose={vi.fn()}
      onCreateThread={onCreateThread}
      onDeleteThread={onDeleteThread}
      onError={onError}
      onOpenThread={onOpenThread}
      onReplyThread={onReplyThread}
      onResolveThread={onResolveThread}
      renderer={renderer}
      source={source}
      threads={threads as PdfCommentThread[]}
    />,
  );
}

async function openThread(threadId = 'thread-pdf'): Promise<void> {
  const pin = await waitFor(() => {
    const element = document.querySelector(`[data-pdf-thread-id="${threadId}"]`);
    expect(element).not.toBeNull();
    return element!;
  });
  fireEvent.click(pin);
}

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

describe('PDF comment threads', () => {
  it('filters wider thread records without a mapping copy', () => {
    const pdf = pdfThread({id: 'pdf-1'});
    const text: PdfThreadLike = {
      ...pdfThread({id: 'text-1'}),
      anchor: {kind: 'text'},
    };
    const image: PdfThreadLike = {
      ...pdfThread({id: 'image-1'}),
      anchor: {kind: 'image', assetId: 'asset-1'},
    };
    const wider: PdfThreadLike[] = [pdf, text, image];

    expect(pdfThreadsForAsset(wider, 'asset-1').map((thread) => thread.id)).toEqual([
      'pdf-1',
    ]);
    expect(wider).toHaveLength(3);
  });

  it('rejects a pdf anchor missing annotationId or page', () => {
    const incomplete: PdfThreadLike = {
      ...pdfThread({id: 'incomplete'}),
      anchor: {kind: 'pdf', assetId: 'asset-1'},
    };
    expect(pdfThreadsForAsset([incomplete], 'asset-1')).toEqual([]);
  });

  it('requires a full thread record, not just an anchor', () => {
    // @ts-expect-error PdfThreadLike requires the thread fields, not only an anchor
    const partial: PdfThreadLike = {anchor: {kind: 'pdf', assetId: 'asset-1'}};
    expect(partial).toBeDefined();
  });

  it('renders badges only for PDF threads on the open asset and page', async () => {
    const textThread: PdfThreadLike = {
      ...pdfThread({id: 'thread-text'}),
      anchor: {kind: 'text'},
    };
    const annotations = fakeAnnotations([seedAnnotation()]);
    renderViewer({
      annotations,
      threads: [
        pdfThread(),
        textThread,
        pdfThread({
          id: 'thread-other-page',
          anchor: {
            kind: 'pdf',
            assetId: source.assetId,
            annotationId: 'annotation-1',
            page: 1,
          },
        }),
        pdfThread({
          id: 'thread-other-asset',
          anchor: {
            kind: 'pdf',
            assetId: 'asset-2',
            annotationId: 'annotation-1',
            page: 0,
          },
        }),
      ],
    });

    await waitFor(() => {
      expect(document.querySelector('[data-pdf-thread-id="thread-pdf"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-pdf-thread-id="thread-text"]')).toBeNull();
    expect(document.querySelector('[data-pdf-thread-id="thread-other-page"]')).toBeNull();
    expect(document.querySelector('[data-pdf-thread-id="thread-other-asset"]')).toBeNull();
    expect(
      document
        .querySelector('[data-pdf-thread-id="thread-pdf"]')
        ?.getAttribute('data-unresolved-count'),
    ).toBe('2');
  });

  it('opens the active annotation panel, shows replies as text, and sends a reply', async () => {
    const onOpenThread = vi.fn();
    const onReplyThread = vi.fn(async () => undefined);
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      canAnnotate: true,
      onOpenThread,
      onReplyThread,
      threads: [pdfThread({body: '<img src=x onerror=alert(1)>'})],
    });

    await openThread();
    expect(await screen.findByText('First reply')).toBeTruthy();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('.lce-pdf-thread-panel img')).toBeNull();
    expect(onOpenThread).toHaveBeenCalledWith('thread-pdf');

    fireEvent.change(screen.getByRole('textbox', {name: 'Reply to PDF thread'}), {
      target: {value: '  Second reply  '},
    });
    fireEvent.click(screen.getByRole('button', {name: 'Reply'}));
    await waitFor(() => {
      expect(onReplyThread).toHaveBeenCalledWith('thread-pdf', 'Second reply');
    });
  });

  it('keeps thread text readable and selectable without mutations for read-only viewers', async () => {
    const onOpenThread = vi.fn();
    const onReplyThread = vi.fn(async () => undefined);
    const onResolveThread = vi.fn(async () => undefined);
    const onDeleteThread = vi.fn(async () => undefined);
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      canAnnotate: false,
      onDeleteThread,
      onOpenThread,
      onReplyThread,
      onResolveThread,
      threads: [pdfThread()],
    });

    await openThread();
    expect(await screen.findByText('Thread body')).toBeTruthy();
    expect(screen.getByText('First reply')).toBeTruthy();
    expect(onOpenThread).toHaveBeenCalledWith('thread-pdf');
    expect(
      screen.queryByRole('textbox', {name: 'Reply to PDF thread'}),
    ).toBeNull();
    expect(screen.queryByRole('button', {name: 'Reply'})).toBeNull();
    expect(
      screen.queryByRole('button', {name: /^(Resolve thread|Reopen thread)$/}),
    ).toBeNull();
    expect(screen.queryByRole('button', {name: 'Delete thread'})).toBeNull();

    const section = screen.getByText('Thread body').closest('section')!;
    const range = document.createRange();
    range.selectNodeContents(section);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toContain('Thread body');
    expect(selection.toString()).toContain('First reply');
  });

  it('shows every thread mutation control when annotation permission is granted', async () => {
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      canAnnotate: true,
      onDeleteThread: vi.fn(async () => undefined),
      onReplyThread: vi.fn(async () => undefined),
      onResolveThread: vi.fn(async () => undefined),
      threads: [pdfThread()],
    });

    await openThread();
    expect(await screen.findByText('Thread body')).toBeTruthy();
    expect(screen.getByText('First reply')).toBeTruthy();
    expect(
      screen.getByRole('textbox', {name: 'Reply to PDF thread'}),
    ).toBeTruthy();
    expect(screen.getByRole('button', {name: 'Reply'})).toBeTruthy();
    expect(screen.getByRole('button', {name: 'Resolve thread'})).toBeTruthy();
    expect(screen.getByRole('button', {name: 'Delete thread'})).toBeTruthy();
  });

  it('routes each badge to the matching thread quote, body, and replies', async () => {
    const onOpenThread = vi.fn();
    renderViewer({
      annotations: fakeAnnotations([
        seedAnnotation(),
        seedAnnotation({id: 'annotation-2'}),
      ]),
      onOpenThread,
      threads: [
        pdfThread({
          id: 'thread-one',
          quote: 'First quote',
          body: 'First body',
          replies: [threadReply('thread-one', 'First thread reply')],
        }),
        pdfThread({
          id: 'thread-two',
          quote: 'Second quote',
          body: 'Second body',
          anchor: {
            kind: 'pdf',
            assetId: source.assetId,
            annotationId: 'annotation-2',
            page: 0,
          },
          replies: [threadReply('thread-two', 'Second thread reply')],
        }),
      ],
    });

    await openThread('thread-one');
    const first = await waitFor(() => {
      const panel = document.querySelector(
        '[data-pdf-thread-panel="thread-one"]',
      );
      expect(panel).not.toBeNull();
      return panel!;
    });
    expect(first.textContent).toContain('First quote');
    expect(first.textContent).toContain('First body');
    expect(first.textContent).toContain('First thread reply');
    expect(
      document.querySelector('[data-pdf-thread-panel="thread-two"]'),
    ).toBeNull();
    expect(onOpenThread).toHaveBeenLastCalledWith('thread-one');

    await openThread('thread-two');
    const second = await waitFor(() => {
      const panel = document.querySelector(
        '[data-pdf-thread-panel="thread-two"]',
      );
      expect(panel).not.toBeNull();
      return panel!;
    });
    expect(second.textContent).toContain('Second quote');
    expect(second.textContent).toContain('Second body');
    expect(second.textContent).toContain('Second thread reply');
    expect(
      document.querySelector('[data-pdf-thread-panel="thread-one"]'),
    ).toBeNull();
    expect(onOpenThread).toHaveBeenLastCalledWith('thread-two');
  });

  it('resolves the open thread through the host callback', async () => {
    const onResolveThread = vi.fn(async () => undefined);
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      canAnnotate: true,
      onResolveThread,
      threads: [pdfThread()],
    });

    await openThread();
    fireEvent.click(screen.getByRole('button', {name: 'Resolve thread'}));
    await waitFor(() => {
      expect(onResolveThread).toHaveBeenCalledWith('thread-pdf', true);
    });
  });

  it('shows a zero count for a resolved badge and reopens its thread', async () => {
    const onResolveThread = vi.fn(async () => undefined);
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      canAnnotate: true,
      onResolveThread,
      threads: [pdfThread({resolved: true})],
    });

    await waitFor(() => {
      expect(
        document
          .querySelector('[data-pdf-thread-id="thread-pdf"]')
          ?.getAttribute('data-unresolved-count'),
      ).toBe('0');
    });
    await openThread();
    fireEvent.click(screen.getByRole('button', {name: 'Reopen thread'}));
    await waitFor(() => {
      expect(onResolveThread).toHaveBeenCalledWith('thread-pdf', false);
    });
  });

  it('creates the annotation before its thread and passes the new annotation id and quote', async () => {
    const annotations = fakeAnnotations();
    const renderer = fakeRenderer();
    vi.mocked((await renderer.open(new ArrayBuffer(0))).textPage).mockResolvedValue(
      textChars('Hello'),
    );
    const order: string[] = [];
    vi.mocked(annotations.create).mockImplementation(async (input) => {
      const created = await annotations.store.create(input);
      order.push(`annotation:${created.id}`);
      return created;
    });
    const onCreateThread = vi.fn(async (input: {
      annotationId: string;
      assetId: string;
      page: number;
      quote: string;
    }) => {
      order.push(`thread:${input.annotationId}`);
      return pdfThread({
        id: 'created-thread',
        anchor: {
          kind: 'pdf',
          assetId: input.assetId,
          annotationId: input.annotationId,
          page: input.page,
        },
      });
    });
    renderViewer({annotations, canAnnotate: true, onCreateThread, renderer});

    const span = await screen.findByText('Hello');
    selectTextRange(span, 1, 4);
    fireEvent.mouseUp(span);
    fireEvent.click(screen.getByRole('button', {name: 'Highlight'}));

    await waitFor(() => expect(onCreateThread).toHaveBeenCalledTimes(1));
    expect(onCreateThread).toHaveBeenCalledWith({
      annotationId: 'pdf-ann-1',
      assetId: source.assetId,
      page: 0,
      quote: 'ell',
    });
    expect(order).toEqual(['annotation:pdf-ann-1', 'thread:pdf-ann-1']);
    expect(await annotations.store.list(source.assetId)).toHaveLength(1);
  });

  it('keeps a new annotation when thread creation fails and retries only the thread', async () => {
    const annotations = fakeAnnotations();
    const renderer = fakeRenderer();
    vi.mocked((await renderer.open(new ArrayBuffer(0))).textPage).mockResolvedValue(
      textChars('Hello'),
    );
    const onError = vi.fn();
    const onCreateThread = vi
      .fn()
      .mockRejectedValueOnce(new Error('comments offline'))
      .mockResolvedValueOnce(
        pdfThread({
          id: 'created-thread',
          anchor: {
            kind: 'pdf',
            assetId: source.assetId,
            annotationId: 'pdf-ann-1',
            page: 0,
          },
        }),
      );
    renderViewer({annotations, canAnnotate: true, onCreateThread, onError, renderer});

    const span = await screen.findByText('Hello');
    selectTextRange(span, 0, 5);
    fireEvent.mouseUp(span);
    fireEvent.click(screen.getByRole('button', {name: 'Highlight'}));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('comments offline');
    expect(alert.textContent).toContain('annotation was kept');
    expect(await annotations.store.list(source.assetId)).toHaveLength(1);
    expect(document.querySelector('[data-pdf-annotation-quad]')).not.toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', {name: 'Retry create thread'}));
    await waitFor(() => expect(onCreateThread).toHaveBeenCalledTimes(2));
    expect(annotations.create).toHaveBeenCalledTimes(1);
    expect(onCreateThread).toHaveBeenLastCalledWith({
      annotationId: 'pdf-ann-1',
      assetId: source.assetId,
      page: 0,
      quote: 'Hello',
    });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('retains reply text and thread controls when reply, resolve, and delete fail', async () => {
    const onError = vi.fn();
    const onReplyThread = vi.fn(async () => {
      throw new Error('reply offline');
    });
    const onResolveThread = vi.fn(async () => {
      throw new Error('resolve offline');
    });
    const onDeleteThread = vi.fn(async () => {
      throw new Error('delete offline');
    });
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      canAnnotate: true,
      onDeleteThread,
      onError,
      onReplyThread,
      onResolveThread,
      threads: [pdfThread()],
    });

    await openThread();
    const replyBox = screen.getByRole('textbox', {
      name: 'Reply to PDF thread',
    }) as HTMLTextAreaElement;
    fireEvent.change(replyBox, {target: {value: 'Keep this reply'}});

    fireEvent.click(screen.getByRole('button', {name: 'Reply'}));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('reply offline');
    });
    expect(onReplyThread).toHaveBeenCalledWith('thread-pdf', 'Keep this reply');
    expect(replyBox.value).toBe('Keep this reply');
    expect(screen.getByText('Thread body')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', {name: 'Resolve thread'}));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('resolve offline');
    });
    expect(replyBox.value).toBe('Keep this reply');
    expect(screen.getByRole('button', {name: 'Resolve thread'})).toBeTruthy();
    expect(screen.getByText('Thread body')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', {name: 'Delete thread'}));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('delete offline');
    });
    expect(replyBox.value).toBe('Keep this reply');
    expect(screen.getByRole('button', {name: 'Delete thread'})).toBeTruthy();
    expect(screen.getByText('Thread body')).toBeTruthy();
    expect(onError).toHaveBeenCalledTimes(3);
  });

  it('leaves the thread intact but unanchored after deleting its annotation', async () => {
    const annotations = fakeAnnotations([seedAnnotation()]);
    const onDeleteThread = vi.fn(async () => undefined);
    const onResolveThread = vi.fn(async () => undefined);
    renderViewer({
      annotations,
      canAnnotate: true,
      onDeleteThread,
      onResolveThread,
      threads: [pdfThread()],
    });

    await openThread();
    fireEvent.click(screen.getByRole('button', {name: 'Delete annotation'}));

    expect(await screen.findByText(/comment thread is no longer anchored/i)).toBeTruthy();
    expect(onDeleteThread).not.toHaveBeenCalled();
    expect(document.querySelector('[data-annotation-id="annotation-1"]')).toBeNull();

    fireEvent.click(screen.getByRole('button', {name: 'Resolve thread'}));
    await waitFor(() => expect(onResolveThread).toHaveBeenCalledWith('thread-pdf', true));
    fireEvent.click(screen.getByRole('button', {name: 'Delete thread'}));
    await waitFor(() => expect(onDeleteThread).toHaveBeenCalledWith('thread-pdf'));
    expect(annotations.delete).toHaveBeenCalledTimes(1);
  });

  it('labels pins with stable per-page numbers, not unresolved counts', async () => {
    const threads = [
      pdfThread({
        id: 'thread-one',
        createdAt: '2026-12-09T00:01:00.000Z',
        replies: [],
      }),
      pdfThread({
        id: 'thread-two',
        createdAt: '2026-12-09T00:02:00.000Z',
        replies: [
          threadReply('thread-two', 'First reply'),
          {...threadReply('thread-two', 'Second reply'), id: 'thread-two-reply-2'},
        ],
      }),
      pdfThread({
        id: 'thread-three',
        createdAt: '2026-12-09T00:03:00.000Z',
        resolved: true,
        replies: [],
      }),
    ];

    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      threads,
    });

    await waitFor(() =>
      expect(document.querySelectorAll('[data-pdf-thread-pin]')).toHaveLength(3),
    );
    const pins = [
      ...document.querySelectorAll<HTMLElement>('[data-pdf-thread-pin]'),
    ];
    expect(pins.map((pin) => pin.textContent)).toEqual(['1', '2', '3']);
    expect(
      pins.map((pin) => pin.getAttribute('data-unresolved-count')),
    ).toEqual(['1', '3', '0']);
    expect(
      pins.map((pin) => pin.getAttribute('data-pdf-comment-number')),
    ).toEqual(['1', '2', '3']);
    expect(pins[0]?.getAttribute('data-pdf-comment-page')).toBe('1');
    expect(pins[0]?.getAttribute('aria-label')).toContain('page 1 comment 1');
    expect(pins[1]?.getAttribute('aria-label')).toContain('page 1 comment 2');
    expect(pins[2]?.getAttribute('data-resolved')).toBe('true');

    const rows = [
      ...document.querySelectorAll<HTMLElement>('.lce-pdf-comment-row'),
    ];
    expect(
      rows.map((row) => row.getAttribute('data-pdf-comment-number')),
    ).toEqual(['1', '2', '3']);
    expect(rows[0]?.textContent).toContain('#1');
    expect(rows[1]?.textContent).toContain('#2');
    expect(
      document.querySelector('[data-pdf-comment-group-page="1"]')
        ?.textContent,
    ).toContain('Page 1');
  });

  it('peeks on first render, opens for a pin, and collapses after a list jump', async () => {
    const threads = [
      pdfThread({id: 'thread-one', createdAt: '2026-12-09T00:01:00.000Z'}),
      pdfThread({id: 'thread-two', createdAt: '2026-12-09T00:02:00.000Z'}),
    ];
    renderViewer({
      annotations: fakeAnnotations([seedAnnotation()]),
      threads,
    });

    const rail = await waitFor(() => {
      const element = document.querySelector('.lce-pdf-thread-panel');
      expect(element).not.toBeNull();
      return element!;
    });
    expect(rail.getAttribute('data-collapsed')).toBe('true');

    fireEvent.click(screen.getByRole('button', {name: 'Expand comments'}));
    expect(rail.getAttribute('data-collapsed')).toBe('false');

    fireEvent.click(
      document.querySelector(
        '.lce-pdf-comment-row[data-pdf-comment-thread-id="thread-two"]',
      )!,
    );
    expect(rail.getAttribute('data-collapsed')).toBe('true');

    fireEvent.click(
      document.querySelector(
        '[data-pdf-thread-pin][data-pdf-thread-id="thread-one"]',
      )!,
    );
    expect(rail.getAttribute('data-collapsed')).toBe('false');
  });
});

describe('pdfThreadNumbers', () => {
  function pageThread(
    id: string,
    page: number,
    createdAt: string,
    resolved = false,
  ): PdfCommentThread {
    return pdfThread({
      id,
      createdAt,
      resolved,
      anchor: {
        kind: 'pdf',
        assetId: source.assetId,
        annotationId: `annotation-${page + 1}`,
        page,
      },
    });
  }

  it('numbers threads per page in creation order, including resolved ones', () => {
    const numbers = pdfThreadNumbers([
      pageThread('page-0-third', 0, '2026-12-09T00:03:00.000Z'),
      pageThread('page-1-first', 1, '2026-12-09T00:00:00.000Z'),
      pageThread('page-0-first', 0, '2026-12-09T00:01:00.000Z'),
      pageThread('page-0-second', 0, '2026-12-09T00:02:00.000Z', true),
    ]);

    expect(numbers.get('page-0-first')).toEqual({page: 0, number: 1});
    expect(numbers.get('page-0-second')).toEqual({page: 0, number: 2});
    expect(numbers.get('page-0-third')).toEqual({page: 0, number: 3});
    expect(numbers.get('page-1-first')).toEqual({page: 1, number: 1});
  });

  it('breaks creation-time ties by thread id', () => {
    const createdAt = '2026-12-09T00:00:00.000Z';
    const numbers = pdfThreadNumbers([
      pageThread('b', 0, createdAt),
      pageThread('a', 0, createdAt),
    ]);

    expect(numbers.get('a')).toEqual({page: 0, number: 1});
    expect(numbers.get('b')).toEqual({page: 0, number: 2});
  });
});
