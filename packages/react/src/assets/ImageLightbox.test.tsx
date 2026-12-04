// @vitest-environment jsdom
import {cleanup, fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {JSX} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AssetsProvider} from './AssetsContext';
import {ImageLightbox} from './ImageLightbox';
import type {CommentThread} from '../comments/types';
import type {AssetsConfig} from './types';

const createObjectURL = vi.fn<(blob: Blob) => string>(
  (blob) => `blob:lightbox-${blob.type}`,
);
const revokeObjectURL = vi.fn<(url: string) => void>();
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

beforeEach(() => {
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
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
});

afterEach(() => {
  cleanup();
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

function assetsWith(
  fetchAsset: AssetsConfig['fetch'],
): AssetsConfig {
  return {fetch: fetchAsset, upload: vi.fn()};
}

function renderLightbox({
  fetchAsset,
  onClose = vi.fn(),
  onAnnotate,
  canAnnotate = false,
  alt = 'Loaded image',
  threads = [],
  activeThreadId = null,
  onOpenThread,
}: {
  fetchAsset: AssetsConfig['fetch'];
  onClose?: () => void;
  onAnnotate?: (assetId: string, x: number, y: number) => void;
  canAnnotate?: boolean;
  alt?: string;
  threads?: CommentThread[];
  activeThreadId?: string | null;
  onOpenThread?: (threadId: string) => void;
}): {unmount: () => void} {
  const {unmount} = render(
    <AssetsProvider assets={assetsWith(fetchAsset)}>
      <ImageLightbox
        alt={alt}
        asset={{id: 'asset-1'}}
        canAnnotate={canAnnotate}
        onAnnotate={onAnnotate}
        activeThreadId={activeThreadId}
        onClose={onClose}
        onOpenThread={onOpenThread}
        threads={threads}
      />
    </AssetsProvider>,
  );
  return {unmount};
}

describe('ImageLightbox', () => {
  it('is an accessible dialog that fetches only the full rendition', async () => {
    const blob = new Blob(['full-bytes'], {type: 'image/png'});
    const fetchAsset = vi.fn().mockResolvedValue(blob);

    renderLightbox({fetchAsset});

    const dialog = screen.getByRole('dialog', {name: 'Image: Loaded image'});
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe(
      'Loading full-size image…',
    );

    const image = await screen.findByRole('img', {name: 'Loaded image'});
    expect(fetchAsset).toHaveBeenCalledTimes(1);
    expect(fetchAsset).toHaveBeenCalledWith(
      'asset-1',
      'full',
      expect.any(AbortSignal),
    );
    expect(image.getAttribute('src')).toBe('blob:lightbox-image/png');
  });

  it('closes on Escape and on a backdrop click but not a panel click', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));
    const onClose = vi.fn();
    renderLightbox({fetchAsset, onClose});

    await screen.findByRole('img', {name: 'Loaded image'});

    fireEvent.keyDown(
      screen.getByRole('button', {name: 'Close image'}),
      {key: 'Escape'},
    );
    expect(onClose).toHaveBeenCalledTimes(1);

    const dialog = screen.getByRole('dialog');
    fireEvent.click(screen.getByRole('button', {name: 'Close image'}));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', {name: 'Zoom in'}));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('revokes the full blob URL when closed or unmounted', async () => {
    const blob = new Blob(['full-bytes'], {type: 'image/jpeg'});
    const fetchAsset = vi.fn().mockResolvedValue(blob);
    const {unmount} = renderLightbox({fetchAsset});

    await screen.findByRole('img', {name: 'Loaded image'});
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:lightbox-image/jpeg');
  });

  it('shows an error state when the full rendition fails', async () => {
    const fetchAsset = vi.fn().mockRejectedValue(new Error('not found'));

    renderLightbox({fetchAsset});

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Image failed to load.');
    expect(alert.textContent).toContain('not found');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('zooms 1x/2x and resets', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));
    renderLightbox({fetchAsset});

    const image = await screen.findByRole('img', {name: 'Loaded image'});
    const zoomIn = screen.getByRole('button', {name: 'Zoom in'});
    const zoomOut = screen.getByRole('button', {name: 'Zoom out'});
    const reset = screen.getByRole('button', {name: 'Reset zoom'});

    expect(image.getAttribute('data-zoom')).toBe('1');
    expect(zoomOut.hasAttribute('disabled')).toBe(true);
    expect(reset.hasAttribute('disabled')).toBe(true);

    fireEvent.click(zoomIn);
    expect(image.getAttribute('data-zoom')).toBe('2');
    expect(image.parentElement?.style.transform).toBe('scale(2)');
    expect(zoomIn.hasAttribute('disabled')).toBe(true);

    fireEvent.click(zoomOut);
    expect(image.getAttribute('data-zoom')).toBe('1');

    fireEvent.click(zoomIn);
    fireEvent.click(reset);
    expect(image.getAttribute('data-zoom')).toBe('1');
  });

  it('traps Tab focus inside the dialog and starts on the close button', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));
    renderLightbox({fetchAsset});

    const close = screen.getByRole('button', {name: 'Close image'});
    const zoomIn = screen.getByRole('button', {name: 'Zoom in'});

    await waitFor(() => {
      expect(document.activeElement).toBe(close);
    });

    fireEvent.keyDown(close, {key: 'Tab'});
    expect(document.activeElement).toBe(zoomIn);

    fireEvent.keyDown(zoomIn, {key: 'Tab', shiftKey: true});
    expect(document.activeElement).toBe(close);
  });

  it('only offers the annotate action to comment-capable users', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));

    renderLightbox({fetchAsset, onAnnotate: vi.fn()});
    await screen.findByRole('img', {name: 'Loaded image'});
    expect(screen.queryByRole('button', {name: 'Annotate image'})).toBeNull();
  });

  it('enters annotate mode, computes normalized coordinates, and closes', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));
    const onAnnotate = vi.fn();
    const onClose = vi.fn();
    renderLightbox({canAnnotate: true, fetchAsset, onAnnotate, onClose});

    const image = await screen.findByRole('img', {name: 'Loaded image'});
    const annotate = screen.getByRole('button', {name: 'Annotate image'});
    expect(onAnnotate).not.toHaveBeenCalled();

    fireEvent.click(annotate);
    expect(screen.getByRole('status').textContent).toContain(
      'Click the image to place a comment.',
    );
    expect(image.className).toContain('lce-lightbox-image--annotating');

    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue({
      bottom: 100,
      height: 100,
      left: 0,
      right: 200,
      top: 0,
      width: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.click(image, {clientX: 50, clientY: 25});

    expect(onAnnotate).toHaveBeenCalledTimes(1);
    expect(onAnnotate).toHaveBeenCalledWith('asset-1', 0.25, 0.25);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('exits annotate mode on Escape before closing the lightbox', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));
    const onAnnotate = vi.fn();
    const onClose = vi.fn();
    renderLightbox({canAnnotate: true, fetchAsset, onAnnotate, onClose});

    await screen.findByRole('img', {name: 'Loaded image'});
    fireEvent.click(screen.getByRole('button', {name: 'Annotate image'}));

    fireEvent.keyDown(screen.getByRole('button', {name: 'Close image'}), {
      key: 'Escape',
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(
      screen.queryByText(/Click the image to place a comment\./),
    ).toBeNull();

    fireEvent.keyDown(screen.getByRole('button', {name: 'Close image'}), {
      key: 'Escape',
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders image pins and opens the thread when a pin is clicked', async () => {
    const fetchAsset = vi
      .fn()
      .mockResolvedValue(new Blob(['x'], {type: 'image/png'}));
    const onClose = vi.fn();
    const onOpenThread = vi.fn();
    const thread: CommentThread = {
      id: 'thread-1',
      documentId: 'doc-1',
      quote: '',
      body: 'Pinned comment',
      author: {id: 'alice', name: 'Alice', color: '#2563eb'},
      anchor: {kind: 'image', assetId: 'asset-1', x: 0.25, y: 0.4},
      resolved: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      replies: [],
    };

    renderLightbox({fetchAsset, onClose, onOpenThread, threads: [thread]});
    await screen.findByRole('img', {name: 'Loaded image'});

    const pin = screen.getByRole('button', {
      name: 'Open image comment: Pinned comment',
    });
    expect(pin.style.left).toBe('25%');
    expect(pin.style.top).toBe('40%');
    fireEvent.click(pin);
    expect(onOpenThread).toHaveBeenCalledWith('thread-1');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
