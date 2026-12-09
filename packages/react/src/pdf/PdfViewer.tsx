import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type JSX,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {createPortal} from 'react-dom';
import type {PdfDocumentHandle, PdfRenderer} from './renderer';
import {
  PdfViewerError,
  type PdfViewerErrorCode,
  type PdfViewerProps,
} from './types';

type PdfViewerState =
  | {status: 'loading'}
  | {status: 'empty'}
  | {status: 'open'; pageCount: number}
  | {status: 'error'; error: PdfViewerError};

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

/**
 * Modal PDF viewer rendered in a portal on `document.body`, following the
 * image lightbox for focus trapping, Escape, and backdrop behavior. The
 * shell owns the dialog, toolbar, and the canvas / text / annotation layer
 * containers; the document itself is opened through the injected
 * `PdfRenderer`, so no PDF engine is imported here and tiling, text
 * extraction, and annotation rendering are later milestones. Bytes are
 * fetched through an abortable signal and the document handle is closed
 * when the viewer unmounts or opening fails.
 *
 * `PdfNode` mounts this with the values from `CollaborativeEditor`'s `pdf`
 * provider: the renderer and byte loader open the document, while the
 * threads, annotation adapter, and `canAnnotate` flag are carried for the
 * later annotation tools.
 */
export function PdfViewer({
  source,
  loadBytes,
  renderer,
  initialPage,
  onClose,
  onPageChange,
  onError,
}: PdfViewerProps): JSX.Element {
  const [state, setState] = useState<PdfViewerState>({status: 'loading'});
  const [page, setPage] = useState(() => {
    const initial = initialPage ?? 1;
    return Number.isFinite(initial) && initial >= 1 ? Math.floor(initial) : 1;
  });
  const handleRef = useRef<PdfDocumentHandle | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onErrorRef = useRef(onError);

  // Keep the latest `onError` without making it a dependency of the load
  // pipeline: a host passing an inline arrow must not trigger a reload.
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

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
    // Which pipeline stage failed; distinguishes byte delivery (load) from
    // document parsing (open) in the typed error.
    let stage: 'load' | 'open' = 'load';

    setState({status: 'loading'});

    void (async () => {
      // The opened handle lives outside the try so every failure path can
      // close it: it only reaches handleRef after the page count succeeds,
      // so a throw in between would otherwise leak it.
      let opened: PdfDocumentHandle | null = null;
      try {
        const bytes = await loadBytes(controller.signal);
        const buffer =
          bytes instanceof Blob ? await bytes.arrayBuffer() : bytes;
        if (cancelled || controller.signal.aborted) {
          return;
        }
        stage = 'open';
        opened = await renderer.open(buffer);
        if (cancelled) {
          // The viewer went away while opening; nothing else will close it.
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
        handleRef.current = opened;
        opened = null;
        setPage((current) => (current > count ? count : current));
        setState({status: 'open', pageCount: count});
      } catch (error) {
        // The handle never reached handleRef, so nothing else will close it.
        if (opened !== null) {
          opened.close();
          opened = null;
        }
        if (cancelled || controller.signal.aborted) {
          return;
        }
        const viewerError = toViewerError(stage, error);
        setState({status: 'error', error: viewerError});
        onErrorRef.current?.(viewerError);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      handleRef.current?.close();
      handleRef.current = null;
    };
  }, [renderer, loadBytes, source.assetId]);

  // Move focus into the dialog once it opens so keyboard users start inside.
  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  // Escape closes; Tab stays inside the panel, wrapping at both ends.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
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
  }, [onClose]);

  const pageCount = state.status === 'open' ? state.pageCount : null;

  const goToPage = useCallback(
    (target: number) => {
      if (pageCount === null) {
        return;
      }
      const next = Math.min(Math.max(1, target), pageCount);
      if (next === page) {
        return;
      }
      setPage(next);
      onPageChange?.(next);
    },
    [pageCount, page, onPageChange],
  );

  const handleBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (event.target === event.currentTarget) {
      onClose();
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

  return createPortal(
    <div
      aria-label={source.title ? `PDF: ${source.title}` : 'PDF'}
      aria-modal="true"
      className="lce-pdf-backdrop"
      onClick={handleBackdrop}
      role="dialog"
    >
      <div className="lce-pdf-panel" ref={panelRef} tabIndex={-1}>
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
        <div className="lce-pdf-stage">
          {pageCount !== null ? (
            <div className="lce-pdf-page" data-page={page}>
              <div aria-hidden="true" className="lce-pdf-canvas-layer" />
              <div className="lce-pdf-text-layer" />
              <div className="lce-pdf-annotation-layer" />
            </div>
          ) : null}
          {status}
        </div>
      </div>
    </div>,
    document.body,
  );
}
