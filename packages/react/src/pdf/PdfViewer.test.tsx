// @vitest-environment jsdom
// Shell contract tests for the PDF viewer. The engine is a fake: the shell
// must open documents through the injected PdfRenderer without importing any
// PDF engine, and must not render tiles or extract text in this milestone.
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {PdfViewer} from './PdfViewer';
import type {PdfDocumentHandle, PdfRenderer} from './renderer';
import {PdfViewerError} from './types';
import {
  PdfViewer as entryPdfViewer,
  PdfViewerError as entryPdfViewerError,
} from '../index';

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
    renderTile: vi.fn(async () => {
      throw new Error('the shell must not render tiles');
    }),
    textPage: vi.fn(async () => {
      throw new Error('the shell must not extract text');
    }),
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

function renderViewer({
  renderer = fakeRenderer({pageCount: 3}),
  loadBytes = emptyBytes,
  initialPage,
  onClose = vi.fn(),
  onPageChange,
  onError,
}: {
  renderer?: PdfRenderer;
  loadBytes?: (signal: AbortSignal) => Promise<ArrayBuffer | Blob>;
  initialPage?: number;
  onClose?: () => void;
  onPageChange?: (page: number) => void;
  onError?: (error: Error) => void;
}): ReturnType<typeof render> {
  return render(
    <PdfViewer
      initialPage={initialPage}
      loadBytes={loadBytes}
      onClose={onClose}
      onError={onError}
      onPageChange={onPageChange}
      renderer={renderer}
      source={source}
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

  it('exports the viewer contract from the package entry', () => {
    expect(entryPdfViewer).toBe(PdfViewer);
    expect(entryPdfViewerError).toBe(PdfViewerError);
  });
});
