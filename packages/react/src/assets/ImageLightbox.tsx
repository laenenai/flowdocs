import {
  useEffect,
  useRef,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {createPortal} from 'react-dom';
import type {CommentThread} from '../comments/types';
import {imageThreadsForAsset} from './ImageAnnotationsContext';
import {useAssets} from './AssetsContext';

/** Minimal asset shape the lightbox needs: only the opaque id. */
export type ImageLightboxAsset = {
  id: string;
};

export type ImageLightboxProps = {
  /** The asset whose full-resolution bytes are shown. */
  asset: ImageLightboxAsset;
  /** Accessible description, also used as the dialog label. */
  alt: string;
  /** Called on Escape, backdrop click, and the close button. */
  onClose: () => void;
  /** Whether this user may place an image annotation. Defaults to false. */
  canAnnotate?: boolean;
  /**
   * Called with normalized `[0,1]` coordinates when the user clicks the image
   * in annotate mode. The lightbox closes immediately afterwards.
   */
  onAnnotate?: (assetId: string, x: number, y: number) => void;
  /** Every thread in the document; image pins filter by asset id. */
  threads?: CommentThread[];
  /** Thread currently focused in the comments panel. */
  activeThreadId?: string | null;
  /** Open a thread; the lightbox closes so the panel can take focus. */
  onOpenThread?: (threadId: string) => void;
};

type LightboxState =
  | {status: 'loading'}
  | {status: 'loaded'; url: string}
  | {status: 'error'; message: string}
  | {status: 'unavailable'};

type ZoomLevel = 1 | 2;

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

/**
 * Full-resolution image viewer rendered in a portal on `document.body`. It
 * fetches `full` only when mounted (that is, when the viewer opens) and revokes
 * the blob URL on close or unmount. Escape and a backdrop click close it, Tab
 * is trapped inside the dialog, and 1x/2x zoom can be reset.
 */
export function ImageLightbox({
  asset,
  alt,
  canAnnotate = false,
  onClose,
  onAnnotate,
  threads = [],
  activeThreadId = null,
  onOpenThread,
}: ImageLightboxProps): JSX.Element {
  const assets = useAssets();
  const [state, setState] = useState<LightboxState>(() =>
    assets === null ? {status: 'unavailable'} : {status: 'loading'},
  );
  const [zoom, setZoom] = useState<ZoomLevel>(1);
  const [annotating, setAnnotating] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (assets === null) {
      setState({status: 'unavailable'});
      return;
    }

    const controller = new AbortController();
    let objectUrl: string | null = null;
    let cancelled = false;

    setState({status: 'loading'});

    void assets
      .fetch(asset.id, 'full', controller.signal)
      .then((blob) => {
        if (cancelled) {
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setState({status: 'loaded', url: objectUrl});
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        setState({
          status: 'error',
          message:
            error instanceof Error && error.message
              ? error.message
              : 'Could not load the full-size image.',
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (objectUrl !== null) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [assets, asset.id]);

  // Move focus into the dialog once it opens so keyboard users start inside.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Escape first leaves annotate mode, then closes; Tab stays inside the panel,
  // wrapping at both ends.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (annotating) {
          setAnnotating(false);
        } else {
          onClose();
        }
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }

      const panel = panelRef.current;
      if (panel === null) {
        return;
      }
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
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [annotating, onClose]);

  const handleBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.target === event.currentTarget) {
      onClose();
    }
  };

  const handleImageClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    if (!annotating || onAnnotate === undefined) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const x =
      rect.width > 0
        ? Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1)
        : 0.5;
    const y =
      rect.height > 0
        ? Math.min(Math.max((event.clientY - rect.top) / rect.height, 0), 1)
        : 0.5;
    onAnnotate(asset.id, x, y);
    onClose();
  };

  let content: JSX.Element;
  if (state.status === 'unavailable') {
    content = (
      <p className="lce-lightbox-status" role="status">
        Image unavailable
      </p>
    );
  } else if (state.status === 'error') {
    content = (
      <p className="lce-lightbox-status lce-lightbox-error" role="alert">
        Image failed to load.
        <span className="lce-lightbox-error-detail"> {state.message}</span>
      </p>
    );
  } else if (state.status === 'loading') {
    content = (
      <p className="lce-lightbox-status" role="status">
        Loading full-size image…
      </p>
    );
  } else {
    const pins = imageThreadsForAsset(threads, asset.id);
    const threadNumber = new Map(
      threads.map((thread, index) => [thread.id, index + 1]),
    );
    content = (
      <div
        className="lce-lightbox-frame"
        style={{transform: `scale(${zoom})`}}
      >
        <img
          alt={alt}
          className={`lce-lightbox-image${
            annotating ? ' lce-lightbox-image--annotating' : ''
          }`}
          data-zoom={zoom}
          draggable={false}
          onClick={handleImageClick}
          src={state.url}
        />
        {pins.length > 0 ? (
          <span className="lce-lightbox-pins">
            {pins.map((thread) => (
              <button
                aria-label={`Open image comment: ${
                  thread.body.trim() || 'Image annotation'
                }`}
                className={`lce-image-pin${
                  activeThreadId === thread.id
                    ? ' lce-image-pin--active'
                    : ''
                }`}
                data-thread-id={thread.id}
                data-thread-index={threadNumber.get(thread.id)}
                key={thread.id}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onOpenThread?.(thread.id);
                  onClose();
                }}
                onPointerDown={(event) => event.stopPropagation()}
                style={{
                  backgroundColor: thread.author.color ?? '#2563eb',
                  left: `${thread.anchor.x * 100}%`,
                  top: `${thread.anchor.y * 100}%`,
                }}
                title={thread.body.trim() || 'Image annotation'}
                type="button"
              >
                <span aria-hidden="true" className="lce-image-pin-number">
                  {threadNumber.get(thread.id)}
                </span>
              </button>
            ))}
          </span>
        ) : null}
      </div>
    );
  }

  return createPortal(
    <div
      aria-label={alt ? `Image: ${alt}` : 'Image'}
      aria-modal="true"
      className="lce-lightbox-backdrop"
      onClick={handleBackdrop}
      role="dialog"
    >
      <div
        className="lce-lightbox-panel"
        ref={panelRef}
        tabIndex={-1}
      >
        <div className="lce-lightbox-toolbar">
          <button
            aria-label="Zoom out"
            className="lce-lightbox-button"
            disabled={zoom === 1}
            onClick={() => setZoom(1)}
            type="button"
          >
            Zoom out
          </button>
          <button
            aria-label="Zoom in"
            className="lce-lightbox-button"
            disabled={zoom === 2}
            onClick={() => setZoom(2)}
            type="button"
          >
            Zoom in
          </button>
          <button
            aria-label="Reset zoom"
            className="lce-lightbox-button"
            disabled={zoom === 1}
            onClick={() => setZoom(1)}
            type="button"
          >
            Reset zoom
          </button>
          {canAnnotate && onAnnotate !== undefined ? (
            <button
              aria-pressed={annotating}
              className={`lce-lightbox-button lce-lightbox-annotate${
                annotating ? ' lce-lightbox-annotate--active' : ''
              }`}
              onClick={() => setAnnotating((current) => !current)}
              type="button"
            >
              Annotate image
            </button>
          ) : null}
          <button
            aria-label="Close image"
            className="lce-lightbox-close"
            onClick={onClose}
            ref={closeRef}
            type="button"
          >
            ×
          </button>
        </div>
        {annotating ? (
          <p className="lce-lightbox-instruction" role="status">
            Click the image to place a comment. Press Escape to cancel.
          </p>
        ) : null}
        <div className="lce-lightbox-stage">{content}</div>
      </div>
    </div>,
    document.body,
  );
}
