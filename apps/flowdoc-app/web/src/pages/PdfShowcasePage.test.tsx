// @vitest-environment jsdom
import { act, configure, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AssetSummary, PdfCommentThread, PdfViewerProps } from 'flowdoc';
import {
  createHttpCommentsAdapter,
  createHttpPdfAnnotationsAdapter,
  createWorkerPdfRenderer,
} from 'flowdoc';
import { useAuth } from '../auth/AuthProvider';
import { getAppConfig } from '../api/client';
import {
  createPdfDocument,
  fetchDocumentAsset,
  listDocumentAssets,
  listPdfDocuments,
  uploadDocumentAsset,
} from '../api/pdfDemo';
import { PdfShowcasePage } from './PdfShowcasePage';

// The page's thumbnail path is async (blob encode + object URL). Under a full
// gate run the machine is loaded enough that Testing Library's 1 s default
// times out intermittently, which reads as a missing thumbnail rather than
// slow work. 5 s matches the rest of the suite's async budget.
configure({asyncUtilTimeout: 5_000});

const DOCUMENT_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';
const ASSET_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

const navigateMock = vi.hoisted(() => vi.fn());
const viewerState = vi.hoisted(() => ({ props: null as unknown }));
const openDocumentMock = vi.hoisted(() => vi.fn());
const workerFactoryMock = vi.hoisted(() => vi.fn());
const pageInfoMock = vi.hoisted(() => vi.fn());
const renderTileMock = vi.hoisted(() => vi.fn());
const freeDocumentMock = vi.hoisted(() => vi.fn());
const commentsListMock = vi.hoisted(() => vi.fn());
const commentsCreateMock = vi.hoisted(() => vi.fn());
const commentsReplyMock = vi.hoisted(() => vi.fn());
const commentsResolveMock = vi.hoisted(() => vi.fn());
const commentsRemoveMock = vi.hoisted(() => vi.fn());
const commentsUnsubscribeMock = vi.hoisted(() => vi.fn());
const commentsSubscribeMock = vi.hoisted(() => vi.fn());
const bitmapCloseMock = vi.hoisted(() => vi.fn());
const drawImageMock = vi.hoisted(() => vi.fn());
const putImageDataMock = vi.hoisted(() => vi.fn());
const createObjectURLMock = vi.hoisted(() => vi.fn());
const revokeObjectURLMock = vi.hoisted(() => vi.fn());

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  getAppConfig: vi.fn(),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

vi.mock('../auth/AuthProvider', () => ({ useAuth: vi.fn() }));

vi.mock('../api/pdfDemo', () => ({
  createPdfDocument: vi.fn(),
  listPdfDocuments: vi.fn(),
  listDocumentAssets: vi.fn(),
  uploadDocumentAsset: vi.fn(),
  fetchDocumentAsset: vi.fn(),
}));


type WorkerRequest = {
  id: number;
  op: 'open' | 'pageInfo' | 'renderTile' | 'textPage' | 'close';
  bytes?: ArrayBuffer;
  page?: number;
  clip?: { x: number; y: number; w: number; h: number };
  scale?: number;
  rotation?: number;
};

/** Browser Worker double: all renderer state and dispatch stay real. */
class ProtocolWorker {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  terminated = false;
  private document: ReturnType<typeof openDocumentMock> | null = null;

  postMessage(request: WorkerRequest): void {
    if (request.op === 'close') {
      this.document?.free();
      this.document = null;
      return;
    }
    queueMicrotask(() => {
      try {
        let result: unknown;
        if (request.op === 'open') {
          this.document = openDocumentMock(new Uint8Array(request.bytes!));
          result = { pageCount: this.document.page_count() };
        } else if (request.op === 'pageInfo') {
          const info = this.document!.page_info(request.page);
          result = {
            widthPt: info.width_pt,
            heightPt: info.height_pt,
            rotation: info.rotation,
            mediaBox: info.media_box,
            cropBox: info.crop_box,
            userUnit: info.user_unit,
          };
        } else if (request.op === 'renderTile') {
          const clip = request.clip!;
          const scale = request.scale!;
          const rotation = request.rotation!;
          const rgba = this.document!.render_tile(request.page, clip, scale, rotation);
          const quarter = ((rotation % 360) + 360) % 360;
          const width = Math.round(clip.w * scale);
          const height = Math.round(clip.h * scale);
          result = {
            width: quarter === 90 || quarter === 270 ? height : width,
            height: quarter === 90 || quarter === 270 ? width : height,
            rgba: rgba.buffer,
          };
        } else {
          result = this.document!.text_page(request.page);
        }
        this.onmessage?.({ data: { id: request.id, ok: true, result } } as MessageEvent);
      } catch (error: unknown) {
        this.onmessage?.({
          data: {
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          },
        } as MessageEvent);
      }
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  dispatchEvent(): boolean {
    return true;
  }
}

vi.mock('flowdoc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('flowdoc')>();
  const { useEffect } = await import('react');

  function MockPdfViewer(props: PdfViewerProps) {
    viewerState.props = props;
    useEffect(() => {
      const controller = new AbortController();
      let active = true;
      let handle: { close(): void } | null = null;
      void props
        .loadBytes(controller.signal)
        .then(async (bytes) => {
          const buffer = bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
          handle = (await props.renderer?.open(buffer)) ?? null;
        })
        .catch((error: unknown) => {
          if (!active || controller.signal.aborted) return;
          props.onError?.(
            new actual.PdfViewerError(
              'open',
              error instanceof Error ? error.message : 'Could not open the document.',
              { cause: error },
            ),
          );
        });
      return () => {
        active = false;
        controller.abort();
        handle?.close();
      };
    }, [props.loadBytes, props.onError, props.renderer]);

    return (
      <section aria-label="PDF viewer">
        <span>{props.source.title}</span>
        {props.canAnnotate ? (
          <div aria-label="PDF annotation tools" role="group">
            <button type="button">Highlight</button>
          </div>
        ) : null}
        <button type="button" onClick={props.onClose}>
          Close viewer
        </button>
      </section>
    );
  }

  return {
    ...actual,
    PdfViewer: MockPdfViewer,
    createHttpCommentsAdapter: vi.fn(),
    createHttpPdfAnnotationsAdapter: vi.fn(),
    createWorkerPdfRenderer: vi.fn(() =>
      actual.createWorkerPdfRenderer({ workerFactory: workerFactoryMock }),
    ),
  };
});

const useAuthMock = vi.mocked(useAuth);
const getAppConfigMock = vi.mocked(getAppConfig);
const createPdfDocumentMock = vi.mocked(createPdfDocument);
const listPdfDocumentsMock = vi.mocked(listPdfDocuments);
const listDocumentAssetsMock = vi.mocked(listDocumentAssets);
const uploadDocumentAssetMock = vi.mocked(uploadDocumentAsset);
const fetchDocumentAssetMock = vi.mocked(fetchDocumentAsset);
const createCommentsMock = vi.mocked(createHttpCommentsAdapter);
const createAnnotationsMock = vi.mocked(createHttpPdfAnnotationsAdapter);
const createWorkerRendererMock = vi.mocked(createWorkerPdfRenderer);

const documentSummary = {
  id: DOCUMENT_ID,
  title: 'Launch review',
  createdAt: '2026-12-09T12:00:00Z',
};

const uploadedAsset: AssetSummary = {
  id: ASSET_ID,
  documentId: DOCUMENT_ID,
  mimeType: 'application/pdf',
  byteSize: 1024,
  width: null,
  height: null,
  sha256: 'b'.repeat(64),
  pageCount: 4,
  pdfMetadata: {
    pageCount: 4,
    mediaBox: { x: 0, y: 0, w: 640, h: 480 },
    cropBox: { x: 0, y: 0, w: 640, h: 480 },
    rotation: 0,
    userUnit: 1,
  },
};

const pdfThread: PdfCommentThread = {
  id: 'thread-1',
  documentId: DOCUMENT_ID,
  quote: 'selected text',
  body: 'selected text',
  author: { id: 'user-1', name: 'Ada', color: '#2563eb' },
  anchor: { kind: 'pdf', assetId: ASSET_ID, annotationId: 'annotation-1', page: 0 },
  resolved: false,
  createdAt: '2026-12-09T12:00:00Z',
  updatedAt: '2026-12-09T12:00:00Z',
  replies: [],
};

function makePdfDocumentFacade() {
  return {
    page_count: () => 4,
    page_info: pageInfoMock,
    render_tile: renderTileMock,
    text_page: () => [],
    free: freeDocumentMock,
  };
}

function authValue(user: { id: string; name: string; email: string; color: string } | null) {
  return {
    loading: false,
    user,
    login: vi.fn(),
    logout: vi.fn(),
  };
}

function renderShowcase(path = '/pdf') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/pdf" element={<PdfShowcasePage />} />
        <Route path="/pdf/:id" element={<PdfShowcasePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function currentViewerProps(): PdfViewerProps {
  return viewerState.props as PdfViewerProps;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function uploadPdf(file = new File(['%PDF-1.7'], 'review.pdf', { type: 'application/pdf' })) {
  fireEvent.change(await screen.findByLabelText('PDF file'), { target: { files: [file] } });
  await screen.findByRole('img', { name: 'Page 1 thumbnail for Launch review' });
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  navigateMock.mockReset();
  viewerState.props = null;
  openDocumentMock.mockReset();
  pageInfoMock.mockReset();
  renderTileMock.mockReset();
  freeDocumentMock.mockReset();
  commentsListMock.mockReset();
  commentsCreateMock.mockReset();
  commentsReplyMock.mockReset();
  commentsResolveMock.mockReset();
  commentsRemoveMock.mockReset();
  commentsUnsubscribeMock.mockReset();
  commentsSubscribeMock.mockReset();
  bitmapCloseMock.mockReset();
  drawImageMock.mockReset();
  putImageDataMock.mockReset();
  createObjectURLMock.mockReset().mockImplementation(() => 'blob:showcase-thumbnail');
  revokeObjectURLMock.mockReset();
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: createObjectURLMock,
    writable: true,
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: revokeObjectURLMock,
    writable: true,
  });

  getAppConfigMock.mockReset().mockResolvedValue({
    collabUrl: 'ws://collab.test',
    bucket: 'default',
    pdfEnabled: true,
  });
  useAuthMock.mockReturnValue(
    authValue({ id: 'user-1', name: 'Ada', email: 'ada@example.com', color: '#2563eb' }),
  );
  createPdfDocumentMock.mockReset().mockResolvedValue({ id: DOCUMENT_ID, title: 'Launch review' });
  listPdfDocumentsMock.mockReset().mockImplementation(async () => [documentSummary]);
  listDocumentAssetsMock.mockReset().mockResolvedValue([]);
  uploadDocumentAssetMock.mockReset().mockResolvedValue(uploadedAsset);
  fetchDocumentAssetMock.mockReset().mockResolvedValue(new Blob(['%PDF-1.7']));
  createWorkerRendererMock.mockClear();
  workerFactoryMock.mockReset().mockImplementation(
    () => new ProtocolWorker() as unknown as Worker,
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([0, 97, 115, 109]))),
  );

  createAnnotationsMock.mockReset().mockReturnValue({
    list: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  });
  commentsListMock.mockResolvedValue([]);
  commentsCreateMock.mockResolvedValue(pdfThread);
  commentsReplyMock.mockResolvedValue(pdfThread);
  commentsResolveMock.mockResolvedValue(pdfThread);
  commentsRemoveMock.mockResolvedValue(undefined);
  commentsSubscribeMock.mockReturnValue(commentsUnsubscribeMock);
  createCommentsMock.mockReset().mockReturnValue({
    list: commentsListMock,
    create: commentsCreateMock,
    reply: commentsReplyMock,
    setResolved: commentsResolveMock,
    remove: commentsRemoveMock,
    subscribe: commentsSubscribeMock,
  });

  pageInfoMock.mockReturnValue({
    width_pt: 640,
    height_pt: 480,
    rotation: 0,
    media_box: { x: 0, y: 0, w: 640, h: 480 },
    crop_box: { x: 0, y: 0, w: 640, h: 480 },
    user_unit: 1,
  });
  renderTileMock.mockImplementation(
    (_page: number, clip: { w: number; h: number }, scale: number) =>
      new Uint8Array(Math.round(clip.w * scale) * Math.round(clip.h * scale) * 4),
  );
  openDocumentMock.mockImplementation(makePdfDocumentFacade);

  class FakeImageData {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    readonly close = bitmapCloseMock;

    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  }
  vi.stubGlobal('ImageData', FakeImageData);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ({ drawImage: drawImageMock, putImageData: putImageDataMock }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(
    (callback: BlobCallback) => callback(new Blob(['thumbnail'], { type: 'image/png' })),
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCreateObjectURL === undefined) {
    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  } else {
    URL.createObjectURL = originalCreateObjectURL;
  }
  if (originalRevokeObjectURL === undefined) {
    delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  } else {
    URL.revokeObjectURL = originalRevokeObjectURL;
  }
});

describe('PdfShowcasePage', () => {
  it.each(['/pdf', `/pdf/${DOCUMENT_ID}`])(
    'shows the disabled notice and hides all PDF creation and open controls at %s',
    async (path) => {
      getAppConfigMock.mockResolvedValue({
        collabUrl: 'ws://collab.test',
        bucket: 'default',
        pdfEnabled: false,
      });
      renderShowcase(path);

      expect(await screen.findByRole('status')).toHaveProperty(
        'textContent',
        expect.stringContaining('PDF support is disabled'),
      );
      expect(screen.queryByRole('form', { name: 'Create a PDF review' })).toBeNull();
      expect(screen.queryByLabelText('PDF file')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Use sample PDF' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Open PDF/ })).toBeNull();
    },
  );

  it('refetches on focus, closes the open viewer, clears selection, and revokes thumbnails', async () => {
    commentsListMock.mockResolvedValue([pdfThread]);
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await uploadPdf();
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));
    expect(await screen.findByRole('region', { name: 'PDF viewer' })).toBeTruthy();
    await waitFor(() => expect(currentViewerProps().threads).toHaveLength(1));
    act(() => currentViewerProps().onOpenThread?.('thread-1'));
    expect(screen.getByRole('complementary', { name: 'Selected thread' })).toBeTruthy();

    getAppConfigMock.mockResolvedValue({
      collabUrl: 'ws://collab.test',
      bucket: 'default',
      pdfEnabled: false,
    });
    fireEvent.focus(window);

    expect(await screen.findByRole('status')).toHaveProperty(
      'textContent',
      expect.stringContaining('PDF support is disabled'),
    );
    expect(screen.queryByRole('region', { name: 'PDF viewer' })).toBeNull();
    expect(screen.queryByRole('complementary', { name: 'Selected thread' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Open PDF/ })).toBeNull();
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:showcase-thumbnail');
    expect(getAppConfigMock).toHaveBeenCalledTimes(2);
  });

  it('refetches the kill switch when the document becomes visible', async () => {
    renderShowcase();
    expect(await screen.findByRole('button', { name: 'New PDF review' })).toBeTruthy();
    getAppConfigMock.mockResolvedValue({
      collabUrl: 'ws://collab.test',
      bucket: 'default',
      pdfEnabled: false,
    });

    fireEvent(document, new Event('visibilitychange'));

    expect(await screen.findByRole('status')).toBeTruthy();
    expect(getAppConfigMock).toHaveBeenCalledTimes(2);
  });

  it('ignores an older enabled response that arrives after a newer disabled response', async () => {
    const mountRequest = deferred<{ collabUrl: string; bucket: string; pdfEnabled: boolean }>();
    const focusRequest = deferred<{ collabUrl: string; bucket: string; pdfEnabled: boolean }>();
    getAppConfigMock
      .mockImplementationOnce(() => mountRequest.promise)
      .mockImplementationOnce(() => focusRequest.promise);
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await waitFor(() => expect(getAppConfigMock).toHaveBeenCalledTimes(1));

    fireEvent.focus(window);
    expect(getAppConfigMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      focusRequest.resolve({
        collabUrl: 'ws://collab.test',
        bucket: 'default',
        pdfEnabled: false,
      });
      await focusRequest.promise;
    });
    await act(async () => {
      mountRequest.resolve({
        collabUrl: 'ws://collab.test',
        bucket: 'default',
        pdfEnabled: true,
      });
      await mountRequest.promise;
    });

    expect(screen.getByRole('status').textContent).toContain('PDF support is disabled');
    expect(screen.queryByLabelText('PDF file')).toBeNull();
    expect(screen.queryByRole('button', { name: /Open PDF/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'PDF viewer' })).toBeNull();
  });

  it('ignores an older disabled response that arrives after a newer enabled response', async () => {
    const mountRequest = deferred<{ collabUrl: string; bucket: string; pdfEnabled: boolean }>();
    const focusRequest = deferred<{ collabUrl: string; bucket: string; pdfEnabled: boolean }>();
    getAppConfigMock
      .mockImplementationOnce(() => mountRequest.promise)
      .mockImplementationOnce(() => focusRequest.promise);
    renderShowcase();
    await waitFor(() => expect(getAppConfigMock).toHaveBeenCalledTimes(1));

    fireEvent.focus(window);
    expect(getAppConfigMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      focusRequest.resolve({
        collabUrl: 'ws://collab.test',
        bucket: 'default',
        pdfEnabled: true,
      });
      await focusRequest.promise;
    });
    expect(await screen.findByRole('button', { name: 'New PDF review' })).toBeTruthy();
    await act(async () => {
      mountRequest.resolve({
        collabUrl: 'ws://collab.test',
        bucket: 'default',
        pdfEnabled: false,
      });
      await mountRequest.promise;
    });

    expect(screen.getByRole('button', { name: 'New PDF review' })).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Create a PDF review' })).not.toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('creates a document and navigates without initializing PDFium on the empty gallery', async () => {
    listPdfDocumentsMock.mockResolvedValue([]);
    renderShowcase();

    expect(await screen.findByText('No PDF reviews yet.')).toBeTruthy();
    expect(workerFactoryMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByLabelText('PDF document title'), {
      target: { value: '  Launch review  ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'New PDF review' }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(`/pdf/${DOCUMENT_ID}`));
    expect(createPdfDocumentMock).toHaveBeenCalledWith('Launch review');
    expect(workerFactoryMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('constructs the worker renderer without starting a worker on the gallery', () => {
    renderShowcase();

    expect(createWorkerRendererMock).toHaveBeenCalledTimes(1);
    expect(createWorkerRendererMock).toHaveBeenCalledWith();
    expect(workerFactoryMock).not.toHaveBeenCalled();
  });

  it('uploads, renders and releases a 320px thumbnail, then opens the viewer with one byte load', async () => {
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await screen.findByRole('heading', { name: 'Launch review' });
    await uploadPdf();

    expect(uploadDocumentAssetMock).toHaveBeenCalledWith(DOCUMENT_ID, expect.any(File));
    expect(renderTileMock).toHaveBeenCalledWith(
      0,
      expect.objectContaining({ w: 640, h: 480 }),
      0.5,
      0,
    );
    expect(putImageDataMock).toHaveBeenCalledTimes(1);
    expect(freeDocumentMock).toHaveBeenCalledTimes(1);
    expect(bitmapCloseMock).toHaveBeenCalledTimes(1);
    expect(workerFactoryMock).toHaveBeenCalledTimes(1);

    fetchDocumentAssetMock.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));

    expect(await screen.findByRole('region', { name: 'PDF viewer' })).toBeTruthy();
    await waitFor(() => expect(fetchDocumentAssetMock).toHaveBeenCalledTimes(1));
    expect(fetchDocumentAssetMock).toHaveBeenCalledWith(
      DOCUMENT_ID,
      ASSET_ID,
      'full',
      expect.any(AbortSignal),
    );
    expect(screen.getByRole('group', { name: 'PDF annotation tools' })).toBeTruthy();
    expect(currentViewerProps().source).toEqual({
      assetId: ASSET_ID,
      title: 'Launch review',
      pageCount: 4,
      metadata: uploadedAsset.pdfMetadata,
    });
  });

  it('hides annotation tools for a read-only viewer', async () => {
    useAuthMock.mockReturnValue(authValue(null));
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await uploadPdf();
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));

    expect(await screen.findByRole('region', { name: 'PDF viewer' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'PDF annotation tools' })).toBeNull();
    expect(currentViewerProps().canAnnotate).toBe(false);
  });

  it('surfaces the typed viewer error when the engine cannot open the PDF', async () => {
    openDocumentMock
      .mockImplementationOnce(makePdfDocumentFacade)
      .mockImplementationOnce(() => {
        throw new Error('OpenFailed: damaged fixture');
      });
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await uploadPdf();
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('PDF open error');
    expect(alert.textContent).toContain('OpenFailed: damaged fixture');
  });

  it('uploads the generated public sample as showcase.pdf', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('%PDF-1.7'));
    vi.stubGlobal('fetch', fetchMock);
    renderShowcase(`/pdf/${DOCUMENT_ID}`);

    fireEvent.click(await screen.findByRole('button', { name: 'Use sample PDF' }));
    await screen.findByRole('img', { name: 'Page 1 thumbnail for Launch review' });

    expect(fetchMock).toHaveBeenCalledWith('/showcase.pdf');
    const [documentId, file] = uploadDocumentAssetMock.mock.calls[0];
    expect(documentId).toBe(DOCUMENT_ID);
    expect(file.name).toBe('showcase.pdf');
    expect(file.type).toBe('application/pdf');
  });

  it('shows the opened thread in the host panel and switches the selection', async () => {
    commentsListMock.mockResolvedValue([
      {
        ...pdfThread,
        id: 'thread-1',
        quote: 'First quoted passage',
        body: 'First review comment',
        author: { id: 'user-1', name: 'Ada', color: '#2563eb' },
        resolved: false,
      },
      {
        ...pdfThread,
        id: 'thread-2',
        quote: 'Second quoted passage',
        body: 'Second review comment',
        author: { id: 'user-2', name: 'Grace', color: '#7c3aed' },
        resolved: true,
      },
    ]);
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await uploadPdf();
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));
    await screen.findByRole('region', { name: 'PDF viewer' });
    await waitFor(() => expect(currentViewerProps().threads).toHaveLength(2));

    act(() => currentViewerProps().onOpenThread?.('thread-1'));
    let panel = screen.getByRole('complementary', { name: 'Selected thread' });
    expect(panel.textContent).toContain('First quoted passage');
    expect(panel.textContent).toContain('First review comment');
    expect(panel.textContent).toContain('Ada');
    expect(panel.textContent).toContain('Unresolved');

    act(() => currentViewerProps().onOpenThread?.('thread-2'));
    panel = screen.getByRole('complementary', { name: 'Selected thread' });
    expect(panel.textContent).toContain('Second quoted passage');
    expect(panel.textContent).toContain('Second review comment');
    expect(panel.textContent).toContain('Grace');
    expect(panel.textContent).toContain('Resolved');
    expect(panel.textContent).not.toContain('First review comment');
  });

  it('passes only the open asset’s threads to each viewer', async () => {
    const secondAsset: AssetSummary = {
      ...uploadedAsset,
      id: 'asset-2',
      sha256: 'c'.repeat(64),
    };
    uploadDocumentAssetMock
      .mockResolvedValueOnce(uploadedAsset)
      .mockResolvedValueOnce(secondAsset);
    commentsListMock.mockResolvedValue([
      { ...pdfThread, id: 'first-asset-thread' },
      {
        ...pdfThread,
        id: 'second-asset-thread',
        anchor: { ...pdfThread.anchor, assetId: secondAsset.id },
      },
    ]);
    renderShowcase(`/pdf/${DOCUMENT_ID}`);

    await uploadPdf(new File(['%PDF-1.7 first'], 'first.pdf', { type: 'application/pdf' }));
    fireEvent.change(screen.getByLabelText('PDF file'), {
      target: { files: [new File(['%PDF-1.7 second'], 'second.pdf', { type: 'application/pdf' })] },
    });
    await waitFor(() =>
      expect(screen.getAllByRole('img', { name: 'Page 1 thumbnail for Launch review' })).toHaveLength(2),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));
    await waitFor(() => {
      expect(currentViewerProps().source.assetId).toBe(ASSET_ID);
      expect(currentViewerProps().threads?.map((thread) => thread.id)).toEqual([
        'first-asset-thread',
      ]);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Close viewer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 2' }));
    await waitFor(() => {
      expect(currentViewerProps().source.assetId).toBe(secondAsset.id);
      expect(currentViewerProps().threads?.map((thread) => thread.id)).toEqual([
        'second-asset-thread',
      ]);
    });
  });

  it('maps viewer comment mutations to the same-origin comments adapter and refreshes threads', async () => {
    vi.spyOn(crypto, 'randomUUID').mockReturnValue('11111111-1111-4111-8111-111111111111');
    renderShowcase(`/pdf/${DOCUMENT_ID}`);
    await uploadPdf();
    fireEvent.click(screen.getByRole('button', { name: 'Open PDF 1' }));
    await screen.findByRole('region', { name: 'PDF viewer' });

    await currentViewerProps().onCreateThread?.({
      annotationId: 'annotation-1',
      assetId: ASSET_ID,
      page: 0,
      quote: 'selected text',
    });
    await currentViewerProps().onReplyThread?.('thread-1', 'A reply');
    await currentViewerProps().onResolveThread?.('thread-1', true);
    await currentViewerProps().onDeleteThread?.('thread-1');

    expect(createCommentsMock).toHaveBeenCalledWith({ baseUrl: '' });
    expect(createAnnotationsMock).toHaveBeenCalledWith({
      baseUrl: `/api/documents/${DOCUMENT_ID}`,
    });
    expect(commentsCreateMock).toHaveBeenCalledWith(DOCUMENT_ID, {
      id: '11111111-1111-4111-8111-111111111111',
      quote: 'selected text',
      body: 'selected text',
      author: { id: 'user-1', name: 'Ada', color: '#2563eb' },
      assetId: ASSET_ID,
      annotationId: 'annotation-1',
      page: 0,
    });
    expect(commentsReplyMock).toHaveBeenCalledWith(DOCUMENT_ID, 'thread-1', {
      body: 'A reply',
      author: { id: 'user-1', name: 'Ada', color: '#2563eb' },
    });
    expect(commentsResolveMock).toHaveBeenCalledWith(DOCUMENT_ID, 'thread-1', true);
    expect(commentsRemoveMock).toHaveBeenCalledWith(DOCUMENT_ID, 'thread-1');
    expect(commentsSubscribeMock).toHaveBeenCalledWith(
      DOCUMENT_ID,
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(commentsListMock.mock.calls.length).toBeGreaterThanOrEqual(5);
  });
});
