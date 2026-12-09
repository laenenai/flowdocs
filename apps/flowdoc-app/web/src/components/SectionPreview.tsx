import { useEffect, useRef, useState } from 'react';
import { markdownToHtml } from 'flowdoc';

import { ApiError } from '../api/client';
import { loadSectionPreview, rewriteAssetUrls } from '../api/preview';

export type SectionPreviewState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; html: string }
  | { status: 'error'; message: string };

export type SectionPreviewProps = {
  contentDocumentId: string;
  active: boolean;
  canActivate: boolean;
  onActivate(): void;
  /** Bumped when another user's content change should be refetched. */
  revision?: number;
};

function previewError(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) {
    return 'This section is busy. Try again in a moment.';
  }
  return error instanceof Error && error.message.trim() !== ''
    ? `Could not load this section preview. ${error.message}`
    : 'Could not load this section preview.';
}

/** A lazy, socket-free read-only rendering of one section. */
export function SectionPreview({
  contentDocumentId,
  active,
  canActivate,
  onActivate,
  revision = 0,
}: SectionPreviewProps) {
  const [state, setState] = useState<SectionPreviewState>({ status: 'loading' });
  const [retry, setRetry] = useState(0);
  // Off-screen previews do not fetch: the markdown endpoint opens a live room
  // and has a small per-second budget. A generous margin loads a section just
  // before it scrolls into view.
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );
  const placeholderRef = useRef<HTMLDivElement | null>(null);
  const renderedDocumentId = useRef<string | null>(null);
  const hasRendered = useRef(false);

  useEffect(() => {
    if (visible || typeof IntersectionObserver === 'undefined') return undefined;
    const element = placeholderRef.current;
    if (element === null) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: '600px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (active || !visible) return;
    // A pause refresh (revision bump) must not blank the section the reader is
    // already looking at. Only a new content document or the first load shows
    // the loading placeholder.
    const keepContent =
      renderedDocumentId.current === contentDocumentId && hasRendered.current;
    const controller = new AbortController();
    if (!keepContent) setState({ status: 'loading' });
    loadSectionPreview(contentDocumentId, controller.signal)
      .then((markdown) => {
        if (controller.signal.aborted) return;
        renderedDocumentId.current = contentDocumentId;
        hasRendered.current = true;
        setState({
          status: 'ready',
          html:
            markdown.trim() === ''
              ? ''
              : markdownToHtml(rewriteAssetUrls(markdown, contentDocumentId)),
        });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // Keep the last good content on a failed pause refresh; the next
        // content event or the Retry action will try again.
        if (keepContent) return;
        setState({ status: 'error', message: previewError(error) });
      });
    return () => controller.abort();
  }, [active, contentDocumentId, retry, revision, visible]);

  function activate(): void {
    if (canActivate) onActivate();
  }

  if (!visible) {
    return (
      <div
        ref={placeholderRef}
        className="section-preview section-preview-loading"
        aria-busy="true"
      >
        Loading section…
      </div>
    );
  }

  if (state.status === 'loading' || state.status === 'idle') {
    return (
      <div className="section-preview section-preview-loading" aria-busy="true">
        Loading section…
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div className="section-preview section-preview-error" role="alert">
        <p>{state.message}</p>
        <button
          type="button"
          className="button button-small"
          onClick={() => setRetry((value) => value + 1)}
        >
          Retry
        </button>
      </div>
    );
  }

  if (state.html.trim() === '') {
    return (
      <div
        className="section-preview section-preview-empty"
        data-testid="section-preview"
        onClick={activate}
      >
        This section is empty.
      </div>
    );
  }

  return (
    <div
      className={`section-preview${canActivate ? ' is-activatable' : ''}`}
      data-testid="section-preview"
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('a') !== null) return;
        activate();
      }}
      onKeyDown={(event) => {
        if (!canActivate) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          activate();
        }
      }}
      role={canActivate ? 'button' : undefined}
      tabIndex={canActivate ? 0 : undefined}
      // The HTML comes from the editor package's Markdown renderer, not raw
      // user HTML; links/images are emitted by that renderer.
      dangerouslySetInnerHTML={{ __html: state.html }}
    />
  );
}
