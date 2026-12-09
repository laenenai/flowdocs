// @vitest-environment jsdom
// Integration tests for the PDF provider wiring. The `pdf` prop on
// CollaborativeEditor flows through `PdfProvider` into `PdfNode`: the block
// becomes an open button that mounts `PdfViewer` with the injected renderer,
// the page-1 cover prefers the host's `assets.pdf.loadThumbnail` hook and
// otherwise renders page 1 exactly once through the renderer at a small
// scale, and a document without a PDF block never touches the injected
// renderer. Every engine here is a test double; the real engine stays lazy
// (that proof lives in `lazy.test.ts` and `pdfiumRenderer.test.ts`).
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
  PDF_THUMBNAIL_MAX_EDGE,
  PdfProvider,
  usePdf,
  type PdfProviderValue,
} from './PdfProvider';
import type {PdfDocumentHandle, PdfRenderer} from './renderer';

// Same session mocks as the CollaborativeEditor suite: a connected provider
// over an empty Y.Doc, so the rendered document is genuinely local.
vi.mock('@lexical/react/LexicalCollaborationPlugin', () => ({
  CollaborationPluginV2__EXPERIMENTAL: () => null,
}));
vi.mock('../useCollaborationSession', () => ({
  useCollaborationSession: vi.fn(),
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
let objectUrlCounter = 0;

/**
 * jsdom has no canvas implementation (`getContext` returns null), so the
 * renderer-thumbnail tests stub the two browser seams the cover uses:
 * the 2D context and the PNG encoder. The production code under test is
 * untouched; without the stub its typed 'no canvas' error degrades the
 * block to the file icon, which is the correct jsdom behaviour.
 */
function stubCanvasEncode(): {restore: () => void} {
  const drawImage = vi.fn();
  const putImageData = vi.fn();
  const getContext = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({drawImage, putImageData} as never);
  const toBlob = vi
    .spyOn(HTMLCanvasElement.prototype, 'toBlob')
    .mockImplementation((callback: (blob: Blob | null) => void) => {
      callback(new Blob(['page-one-png'], {type: 'image/png'}));
    });
  return {
    restore: () => {
      getContext.mockRestore();
      toBlob.mockRestore();
    },
  };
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
  extensions = singleBlockExtensions,
  pdf,
}: {
  assets?: AssetsConfig | null;
  extensions?: readonly AnyLexicalExtension[];
  pdf?: PdfProviderValue;
}): JSX.Element {
  const resolvedAssets =
    assets === undefined ? defaultHostAssets : (assets ?? undefined);
  return (
    <CollaborativeEditor
      assets={resolvedAssets}
      collabUrl="ws://collab.test"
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
  for (const session of sessions.splice(0)) {
    session.provider.destroy();
    session.awareness.destroy();
    session.doc.destroy();
  }
  vi.restoreAllMocks();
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
    const canvas = stubCanvasEncode();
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

    cleanup();
    canvas.restore();
  });

  it('renders page 1 once for sibling blocks of the same asset', async () => {
    const canvas = stubCanvasEncode();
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

    cleanup();
    canvas.restore();
  });

  it('clears the rendered cover cache when the provider unmounts', async () => {
    const canvas = stubCanvasEncode();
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

    cleanup();
    canvas.restore();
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
