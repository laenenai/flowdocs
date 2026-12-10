import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  PdfViewer,
  PdfViewerError,
  createHttpCommentsAdapter,
  createHttpPdfAnnotationsAdapter,
  createWorkerPdfRenderer,
  type AssetSummary,
  type CommentAuthor,
  type CommentThread,
  type PdfCommentThread,
  type PdfViewerProps,
} from 'flowdoc';

import {
  createPdfDocument,
  fetchDocumentAsset,
  listDocumentAssets,
  listPdfDocuments,
  uploadDocumentAsset,
  type PdfDocumentSummary,
} from '../api/pdfDemo';
import { useAuth } from '../auth/AuthProvider';
import { getAppConfig, type AppConfig } from '../api/client';

const THUMBNAIL_LONG_EDGE = 320;
const COMMENTS_POLL_INTERVAL_MS = 5000;

type CreateThreadInput = Parameters<
  NonNullable<PdfViewerProps['onCreateThread']>
>[0];

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function onlyPdfThreads(threads: CommentThread[]): PdfCommentThread[] {
  return threads.filter((thread): thread is PdfCommentThread => thread.anchor.kind === 'pdf');
}

/**
 * Standalone PDF gallery and review host. The modal viewer is supplied
 * directly; no Lexical provider or node is needed for this document type.
 */
export function PdfShowcasePage() {
  const { id: documentId } = useParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const renderer = useMemo(() => createWorkerPdfRenderer(), []);
  const comments = useMemo(() => createHttpCommentsAdapter({ baseUrl: '' }), []);
  const annotations = useMemo(
    () =>
      documentId === undefined
        ? undefined
        : createHttpPdfAnnotationsAdapter({
            baseUrl: `/api/documents/${encodeURIComponent(documentId)}`,
          }),
    [documentId],
  );

  const [appConfig, setAppConfig] = useState<AppConfig | null>(null);
  const pdfEnabled = appConfig?.pdfEnabled === true;
  const pdfEnabledRef = useRef(pdfEnabled);
  pdfEnabledRef.current = pdfEnabled;
  const [documents, setDocuments] = useState<PdfDocumentSummary[] | null>(null);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [assets, setAssets] = useState<AssetSummary[] | null>(null);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [thumbnails, setThumbnails] = useState<Record<string, string>>({});
  const thumbnailsRef = useRef<Record<string, string>>({});
  const [thumbnailErrors, setThumbnailErrors] = useState<Record<string, string>>({});
  const thumbnailJobs = useRef(new Set<string>());
  const mounted = useRef(true);
  const [viewerAsset, setViewerAsset] = useState<AssetSummary | null>(null);
  const [threads, setThreads] = useState<PdfCommentThread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  const [viewerError, setViewerError] = useState<Error | null>(null);

  const documentTitle =
    documents?.find((document) => document.id === documentId)?.title ?? 'PDF review';
  const canAnnotate = user !== null;
  const activeThread = threads.find((thread) => thread.id === activeThreadId) ?? null;
  const author = useMemo<CommentAuthor>(
    () => ({
      id: user?.id ?? user?.name ?? 'anonymous',
      name: user?.name ?? 'Anonymous',
      color: user?.color,
    }),
    [user],
  );

  const revokeThumbnails = useCallback(() => {
    for (const url of Object.values(thumbnailsRef.current)) {
      URL.revokeObjectURL(url);
    }
    thumbnailsRef.current = {};
  }, []);
  const clearThumbnails = useCallback(() => {
    revokeThumbnails();
    setThumbnails({});
    setThumbnailErrors({});
  }, [revokeThumbnails]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      revokeThumbnails();
    };
  }, [revokeThumbnails]);

  useEffect(() => {
    let active = true;
    let requestVersion = 0;
    const refreshConfig = () => {
      const version = ++requestVersion;
      void getAppConfig()
        .then((config) => {
          if (active && version === requestVersion) setAppConfig(config);
        })
        .catch(() => {
          // Config failures fail closed and also clear an already-open viewer.
          if (active && version === requestVersion) setAppConfig(null);
        });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') refreshConfig();
    };
    refreshConfig();
    window.addEventListener('focus', refreshConfig);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      requestVersion += 1;
      window.removeEventListener('focus', refreshConfig);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  useEffect(() => {
    if (pdfEnabled) return;
    setViewerAsset(null);
    setThreads([]);
    setActiveThreadId(null);
    setViewerError(null);
    setCommentsError(null);
    clearThumbnails();
  }, [clearThumbnails, pdfEnabled]);

  useEffect(() => {
    let active = true;
    setDocumentsError(null);
    void listPdfDocuments()
      .then((loaded) => {
        if (active) setDocuments(loaded);
      })
      .catch((error: unknown) => {
        if (active) setDocumentsError(messageFrom(error));
      });
    return () => {
      active = false;
    };
  }, []);

  const renderThumbnail = useCallback(
    async (asset: AssetSummary) => {
      if (
        !pdfEnabledRef.current ||
        documentId === undefined ||
        asset.mimeType !== 'application/pdf'
      ) {
        return;
      }
      if (thumbnailJobs.current.has(asset.id)) return;
      thumbnailJobs.current.add(asset.id);
      let handle: Awaited<ReturnType<typeof renderer.open>> | null = null;
      let rendered: ImageBitmap | ImageData | null = null;
      try {
        const bytes = await fetchDocumentAsset(documentId, asset.id, 'full');
        if (!mounted.current || !pdfEnabledRef.current) return;
        handle = await renderer.open(await bytes.arrayBuffer());
        if (!mounted.current || !pdfEnabledRef.current) return;
        const info = await handle.pageInfo(0);
        const clip = info.cropBox;
        const scale = THUMBNAIL_LONG_EDGE / Math.max(clip.w, clip.h);
        rendered = await handle.renderTile(0, clip, scale, info.rotation);
        if (!mounted.current || !pdfEnabledRef.current) return;

        const canvas = document.createElement('canvas');
        canvas.width = rendered.width;
        canvas.height = rendered.height;
        const context = canvas.getContext('2d');
        if (context === null) throw new Error('A 2D canvas is required for PDF thumbnails.');
        if (typeof ImageData !== 'undefined' && rendered instanceof ImageData) {
          context.putImageData(rendered, 0, 0);
        } else {
          context.drawImage(rendered as ImageBitmap, 0, 0);
        }
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((encoded) => {
            if (encoded === null) {
              reject(new Error('The PDF thumbnail could not be encoded.'));
            } else {
              resolve(encoded);
            }
          }, 'image/png');
        });
        canvas.width = 0;
        canvas.height = 0;
        if (!mounted.current || !pdfEnabledRef.current) return;
        const url = URL.createObjectURL(blob);
        if (!mounted.current || !pdfEnabledRef.current) {
          URL.revokeObjectURL(url);
          return;
        }
        const previous = thumbnailsRef.current[asset.id];
        if (previous !== undefined && previous !== url) URL.revokeObjectURL(previous);
        thumbnailsRef.current = { ...thumbnailsRef.current, [asset.id]: url };
        setThumbnails(thumbnailsRef.current);
        setThumbnailErrors((current) => {
          const next = { ...current };
          delete next[asset.id];
          return next;
        });
      } catch (error: unknown) {
        if (mounted.current && pdfEnabledRef.current) {
          setThumbnailErrors((current) => ({
            ...current,
            [asset.id]: messageFrom(error),
          }));
        }
      } finally {
        if (rendered !== null) {
          (rendered as ImageBitmap & { close?: () => void }).close?.();
        }
        handle?.close();
        thumbnailJobs.current.delete(asset.id);
      }
    },
    [documentId, renderer],
  );

  useEffect(() => {
    if (documentId === undefined || !pdfEnabled) {
      setAssets(null);
      clearThumbnails();
      return;
    }
    let active = true;
    setAssets(null);
    setAssetsError(null);
    clearThumbnails();
    setViewerAsset(null);
    setViewerError(null);
    void listDocumentAssets(documentId)
      .then((loaded) => {
        if (!active) return;
        setAssets(loaded);
        for (const asset of loaded) void renderThumbnail(asset);
      })
      .catch((error: unknown) => {
        if (active) setAssetsError(messageFrom(error));
      });
    return () => {
      active = false;
    };
  }, [clearThumbnails, documentId, pdfEnabled, renderThumbnail]);

  const refreshThreads = useCallback(
    async (signal?: AbortSignal) => {
      if (documentId === undefined) return;
      const listed = await comments.list(documentId, signal);
      if (pdfEnabledRef.current) setThreads(onlyPdfThreads(listed));
    },
    [comments, documentId],
  );

  useEffect(() => {
    if (documentId === undefined || viewerAsset === null) return;
    const controller = new AbortController();
    let active = true;
    let interval: number | undefined;
    const refresh = () => {
      void refreshThreads(controller.signal).catch((error: unknown) => {
        if (active && !controller.signal.aborted) setCommentsError(messageFrom(error));
      });
    };
    setThreads([]);
    setCommentsError(null);
    refresh();

    const unsubscribe = comments.subscribe?.(documentId, refresh, controller.signal);
    if (unsubscribe === undefined) {
      interval = window.setInterval(refresh, COMMENTS_POLL_INTERVAL_MS);
    }
    return () => {
      active = false;
      controller.abort();
      unsubscribe?.();
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [comments, documentId, refreshThreads, viewerAsset]);

  async function handleCreate(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!pdfEnabledRef.current) return;
    const trimmed = title.trim();
    if (trimmed === '') {
      setCreateError('Enter a title for the PDF review.');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createPdfDocument(trimmed);
      navigate(`/pdf/${created.id}`);
    } catch (error: unknown) {
      setCreateError(messageFrom(error));
      setCreating(false);
    }
  }

  async function upload(file: File): Promise<void> {
    if (!pdfEnabledRef.current || uploading || documentId === undefined) return;
    if (file.type !== 'application/pdf') {
      setUploadError('Choose a PDF file.');
      return;
    }
    setUploading(true);
    setUploadError(null);
    try {
      const asset = await uploadDocumentAsset(documentId, file);
      setAssets((current) => [...(current ?? []), asset]);
      await renderThumbnail(asset);
    } catch (error: unknown) {
      setUploadError(messageFrom(error));
    } finally {
      setUploading(false);
    }
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (file !== undefined) void upload(file);
    input.value = '';
  }

  async function handleSample(): Promise<void> {
    if (!pdfEnabledRef.current) return;
    try {
      const response = await fetch('/showcase.pdf');
      if (!response.ok) throw new Error(`The sample PDF returned ${response.status}.`);
      const bytes = await response.blob();
      await upload(
        new File([bytes], 'showcase.pdf', {
          type: 'application/pdf',
        }),
      );
    } catch (error: unknown) {
      setUploadError(messageFrom(error));
    }
  }

  const loadBytes = useCallback(
    async (signal: AbortSignal) => {
      if (documentId === undefined || viewerAsset === null) {
        throw new Error('No PDF asset is open.');
      }
      return fetchDocumentAsset(documentId, viewerAsset.id, 'full', signal);
    },
    [documentId, viewerAsset],
  );

  const requireAuthor = useCallback((): CommentAuthor => {
    if (!canAnnotate) throw new Error('This PDF is read-only.');
    return author;
  }, [author, canAnnotate]);

  const onCreateThread = useCallback(
    async (input: CreateThreadInput): Promise<PdfCommentThread> => {
      if (documentId === undefined) throw new Error('No PDF document is open.');
      const created = await comments.create(documentId, {
        id: crypto.randomUUID(),
        quote: input.quote,
        body: input.body ?? (input.quote.trim() === '' ? 'PDF annotation' : input.quote),
        author: requireAuthor(),
        assetId: input.assetId,
        annotationId: input.annotationId,
        page: input.page,
      });
      await refreshThreads();
      if (created.anchor.kind !== 'pdf') {
        throw new Error('The comments API returned a non-PDF thread.');
      }
      return created as PdfCommentThread;
    },
    [comments, documentId, refreshThreads, requireAuthor],
  );

  const onReplyThread = useCallback(
    async (threadId: string, body: string) => {
      if (documentId === undefined) throw new Error('No PDF document is open.');
      await comments.reply(documentId, threadId, { body, author: requireAuthor() });
      await refreshThreads();
    },
    [comments, documentId, refreshThreads, requireAuthor],
  );

  const onResolveThread = useCallback(
    async (threadId: string, resolved: boolean) => {
      if (documentId === undefined) throw new Error('No PDF document is open.');
      requireAuthor();
      await comments.setResolved(documentId, threadId, resolved);
      await refreshThreads();
    },
    [comments, documentId, refreshThreads, requireAuthor],
  );

  const onDeleteThread = useCallback(
    async (threadId: string) => {
      if (documentId === undefined) throw new Error('No PDF document is open.');
      requireAuthor();
      await comments.remove(documentId, threadId);
      await refreshThreads();
    },
    [comments, documentId, refreshThreads, requireAuthor],
  );

  const onOpenThread = useCallback((threadId: string) => {
    setActiveThreadId(threadId);
  }, []);
  const onViewerError = useCallback((error: Error) => setViewerError(error), []);
  const closeViewer = useCallback(() => {
    setViewerAsset(null);
    setActiveThreadId(null);
    setViewerError(null);
  }, []);

  const disabledNotice = pdfEnabled ? null : (
    <div className="banner banner-info" role="status">
      PDF support is disabled by the host. Existing PDF downloads remain available.
    </div>
  );

  if (documentId === undefined) {
    return (
      <main className="page">
        <div className="page-heading">
          <div>
            <h1>PDF review</h1>
            <p className="muted">Upload, inspect, and annotate standalone PDF documents.</p>
          </div>
        </div>
        {disabledNotice}
        {pdfEnabled ? (
        <form
          aria-label="Create a PDF review"
          onSubmit={(event) => void handleCreate(event)}
          style={{ display: 'flex', alignItems: 'end', gap: 12, flexWrap: 'wrap', marginBottom: 32 }}
        >
          <label className="field" htmlFor="pdf-document-title">
            <span>PDF document title</span>
            <input
              id="pdf-document-title"
              maxLength={200}
              onChange={(event) => setTitle(event.currentTarget.value)}
              placeholder="Quarterly review"
              value={title}
            />
          </label>
          <button className="button button-primary" disabled={creating} type="submit">
            {creating ? 'Creating…' : 'New PDF review'}
          </button>
        </form>
        ) : null}
        {createError !== null ? (
          <div className="banner banner-error" role="alert">{createError}</div>
        ) : null}
        {documentsError !== null ? (
          <div className="banner banner-error" role="alert">{documentsError}</div>
        ) : null}
        {documents === null ? (
          <div className="loading-panel" aria-busy="true">Loading PDF reviews…</div>
        ) : documents.length === 0 ? (
          <p className="muted">No PDF reviews yet.</p>
        ) : (
          <ul className="tree-list">
            {documents.map((document) => (
              <li className="tree-list-item" key={document.id}>
                <Link className="tree-list-link" to={`/pdf/${document.id}`}>{document.title}</Link>
                {document.createdAt !== undefined ? (
                  <time dateTime={document.createdAt}>
                    {new Date(document.createdAt).toLocaleString()}
                  </time>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </main>
    );
  }

  return (
    <>
      <main className="page">
        <div className="page-heading">
          <div>
            <Link className="muted" to="/pdf">PDF review</Link>
            <h1>{documentTitle}</h1>
            <p className="muted">Upload a PDF, render its first page, and open the review tools.</p>
          </div>
        </div>
        {disabledNotice}
        {pdfEnabled ? (
        <section aria-label="Upload a PDF" style={{ display: 'grid', gap: 12, marginBottom: 28 }}>
          <label className="field" htmlFor="pdf-file">
            <span>PDF file</span>
            <input
              accept="application/pdf"
              disabled={uploading}
              id="pdf-file"
              onChange={handleFileChange}
              type="file"
            />
          </label>
          <div>
            <button
              className="button"
              disabled={uploading}
              onClick={() => void handleSample()}
              type="button"
            >
              Use sample PDF
            </button>
          </div>
          {uploading ? <span className="muted" role="status">Uploading and rendering…</span> : null}
          {uploadError !== null ? (
            <div className="banner banner-error" role="alert">{uploadError}</div>
          ) : null}
        </section>
        ) : null}
        {pdfEnabled ? (
        <>
        {assetsError !== null ? (
          <div className="banner banner-error" role="alert">{assetsError}</div>
        ) : null}
        {commentsError !== null ? (
          <div className="banner banner-error" role="alert">{commentsError}</div>
        ) : null}
        {assets === null ? (
          <div className="loading-panel" aria-busy="true">Loading uploaded PDFs…</div>
        ) : assets.length === 0 ? (
          <p className="muted">No PDF uploaded yet.</p>
        ) : (
          <ul
            aria-label="Uploaded PDFs"
            style={{ display: 'flex', gap: 20, flexWrap: 'wrap', listStyle: 'none', margin: 0, padding: 0 }}
          >
            {assets.map((asset, index) => (
              <li
                key={asset.id}
                style={{
                  background: 'var(--surface)',
                  border: '1px solid var(--border)',
                  borderRadius: 12,
                  boxShadow: 'var(--shadow-sm)',
                  display: 'grid',
                  gap: 12,
                  padding: 16,
                  width: 352,
                }}
              >
                <strong>PDF {index + 1}</strong>
                {thumbnails[asset.id] !== undefined ? (
                  <img
                    alt={`Page 1 thumbnail for ${documentTitle}`}
                    src={thumbnails[asset.id]}
                    style={{
                      background: 'var(--surface-subtle)',
                      border: '1px solid var(--border)',
                      display: 'block',
                      height: 'auto',
                      maxWidth: '100%',
                      width: THUMBNAIL_LONG_EDGE,
                    }}
                  />
                ) : (
                  <div className="loading-panel" aria-busy="true" style={{ minHeight: 180 }}>
                    Rendering thumbnail…
                  </div>
                )}
                <span className="muted">
                  {asset.pageCount === undefined
                    ? 'PDF'
                    : asset.pageCount === 1
                      ? '1 page'
                      : `${asset.pageCount} pages`}
                </span>
                {thumbnailErrors[asset.id] !== undefined ? (
                  <span className="banner banner-error" role="alert">
                    Could not render the thumbnail. {thumbnailErrors[asset.id]}
                  </span>
                ) : null}
                <button
                  className="button button-primary"
                  onClick={() => {
                    if (!pdfEnabledRef.current) return;
                    setActiveThreadId(null);
                    setViewerError(null);
                    setViewerAsset(asset);
                  }}
                  type="button"
                >
                  Open PDF {index + 1}
                </button>
              </li>
            ))}
          </ul>
        )}
        </>
        ) : null}
      </main>
      {pdfEnabled && activeThread !== null ? (
        <aside
          aria-label="Selected thread"
          style={{
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 12,
            bottom: 24,
            boxShadow: 'var(--shadow-md)',
            maxHeight: '40vh',
            maxWidth: 360,
            overflow: 'auto',
            padding: 16,
            position: 'fixed',
            right: 24,
            width: 'calc(100% - 48px)',
            zIndex: 10000,
          }}
        >
          <div className="page-heading" style={{ marginBottom: 12 }}>
            <h2 style={{ margin: 0 }}>Selected thread</h2>
            <span className="count-pill">
              {activeThread.resolved ? 'Resolved' : 'Unresolved'}
            </span>
          </div>
          <strong>{activeThread.author.name}</strong>
          <p>{activeThread.body}</p>
          {activeThread.quote !== '' ? <blockquote>{activeThread.quote}</blockquote> : null}
        </aside>
      ) : null}
      {pdfEnabled && viewerError !== null ? (
        <div
          className="banner banner-error"
          role="alert"
          style={{ left: 24, position: 'fixed', right: 24, top: 24, zIndex: 10000 }}
        >
          {viewerError instanceof PdfViewerError
            ? `PDF ${viewerError.code} error: ${viewerError.message}`
            : `PDF viewer error: ${viewerError.message}`}
        </div>
      ) : null}
      {pdfEnabled && viewerAsset !== null && annotations !== undefined ? (
        <PdfViewer
          annotations={annotations}
          canAnnotate={canAnnotate}
          key={viewerAsset.id}
          loadBytes={loadBytes}
          onClose={closeViewer}
          onCreateThread={onCreateThread}
          onDeleteThread={onDeleteThread}
          onError={onViewerError}
          onOpenThread={onOpenThread}
          onReplyThread={onReplyThread}
          onResolveThread={onResolveThread}
          renderer={renderer}
          source={{
            assetId: viewerAsset.id,
            title: documentTitle,
            pageCount: viewerAsset.pageCount ?? null,
            metadata: viewerAsset.pdfMetadata ?? null,
          }}
          threads={threads.filter(
            (thread) =>
              thread.anchor.kind === 'pdf' && thread.anchor.assetId === viewerAsset.id,
          )}
        />
      ) : null}
    </>
  );
}
