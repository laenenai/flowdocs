import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ApiError,
  createDocument,
  deleteDocument,
  getErrorMessage,
  importFlowdoc,
  listBucketDocuments,
  listBuckets,
  renameDocument,
  type BucketSummary,
  type DocumentSummary,
} from '../api';
import {
  FLOWDOC_IMPORT_ACCEPT,
  mergeImportedDocument,
  validateFlowdocImportFile,
} from '../flowdoc';
import { formatRelativeTime } from '../time';

type RenameState = {
  id: string;
  value: string;
};

/** Milliseconds the import warnings stay visible before navigation. */
const IMPORT_WARNING_DELAY_MS = 5000;

/**
 * Import failures get status-specific guidance; every other error passes the
 * server's own message through.
 */
function describeFlowdocImportError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) {
      return 'FlowDoc import failed. You need write access to this bucket. Ask for access or choose another bucket.';
    }
    if (error.status === 409) {
      return 'FlowDoc import failed. A document with that key already exists. Choose a different key and try again.';
    }
    if (error.status === 413) {
      return 'FlowDoc import failed. The archive is too large (the limit is 100 MiB). Export it again without history to shrink the file.';
    }
    if (error.status === 422) {
      return `FlowDoc import failed. The archive is not valid: ${getErrorMessage(
        error,
      )}`;
    }
  }
  return `FlowDoc import failed. ${getErrorMessage(error)}`;
}

export function DocumentsPage() {
  const navigate = useNavigate();
  const [buckets, setBuckets] = useState<BucketSummary[] | null>(null);
  const [bucket, setBucket] = useState('');
  const [prefixDraft, setPrefixDraft] = useState('');
  const [prefix, setPrefix] = useState('');
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const cancelRenameRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [importPanelOpen, setImportPanelOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importKey, setImportKey] = useState('');
  const [importTitle, setImportTitle] = useState('');
  const [importIncludeHistory, setImportIncludeHistory] = useState(true);
  const [importing, setImporting] = useState(false);
  /**
   * True while a successful import is waiting out its warning notice before
   * navigating. New submissions are ignored until that navigation fires, so
   * import B can never cancel import A's.
   */
  const [pendingNavigation, setPendingNavigation] = useState(false);
  const importToggleRef = useRef<HTMLButtonElement>(null);
  const importNavigateTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (importNavigateTimer.current !== null) {
        window.clearTimeout(importNavigateTimer.current);
        importNavigateTimer.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    listBuckets()
      .then((nextBuckets) => {
        if (cancelled) {
          return;
        }
        setBuckets(nextBuckets);
        const preferred =
          nextBuckets.find((entry) => entry.name === 'default') ??
          nextBuckets[0];
        setBucket(preferred?.name ?? '');
        setLoadError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(getErrorMessage(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!bucket) {
      return;
    }
    let cancelled = false;
    setDocuments(null);

    listBucketDocuments(bucket, {
      ...(prefix === '' ? {} : {prefix}),
    })
      .then((page) => {
        if (!cancelled) {
          setDocuments(page.documents);
          setLoadError(null);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(getErrorMessage(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [bucket, prefix]);

  async function handleCreate() {
    if (creating || !bucket) {
      return;
    }

    setCreating(true);
    setActionError(null);
    try {
      const document = await createDocument(bucket);
      navigate(`/doc/${document.id}`);
    } catch (error) {
      setActionError(getErrorMessage(error));
      setCreating(false);
    }
  }

  function closeImportPanel() {
    setImportPanelOpen(false);
    importToggleRef.current?.focus();
  }

  function handleImportPanelKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !importing) {
      event.preventDefault();
      closeImportPanel();
    }
  }

  function handleImportFileChange(event: ChangeEvent<HTMLInputElement>) {
    setImportFile(event.target.files?.[0] ?? null);
  }

  function resetImportPanel() {
    setImportFile(null);
    setImportKey('');
    setImportTitle('');
    setImportIncludeHistory(true);
  }

  async function handleImportFlowdoc() {
    const file = importFile;
    if (importing || pendingNavigation || !bucket || file === null) {
      return;
    }

    // The server re-checks and stays authoritative; this avoids a pointless
    // 100 MiB upload for files that can only be rejected.
    const sizeError = validateFlowdocImportFile(file);
    if (sizeError !== null) {
      setActionError(sizeError);
      return;
    }

    setImporting(true);
    setActionError(null);
    try {
      const key = importKey.trim();
      const title = importTitle.trim();
      const result = await importFlowdoc(bucket, file, {
        ...(key === '' ? {} : { key }),
        ...(title === '' ? {} : { title }),
        includeHistory: importIncludeHistory,
      });

      const destination = `/doc/${result.document.id}`;
      const warnings = result.warnings;
      resetImportPanel();
      setImportPanelOpen(false);

      // The new document must be discoverable immediately, even while the
      // warnings delay navigation or leaving the page cancels it outright.
      setDocuments((previous) =>
        mergeImportedDocument(previous, result.document, prefix),
      );

      if (warnings.length === 0) {
        navigate(destination);
      } else {
        // Let the reader see what the import skipped before the page moves
        // on. Navigation fires come what may — a second import cannot cancel
        // this timer, because submissions are blocked while it is pending.
        const summary =
          warnings.length === 1 ? 'one warning' : `${warnings.length} warnings`;
        setNotice(
          `Imported “${file.name}” with ${summary}: ${warnings.join(
            ' ',
          )} Opening the new document…`,
        );
        setPendingNavigation(true);
        importNavigateTimer.current = window.setTimeout(() => {
          importNavigateTimer.current = null;
          setPendingNavigation(false);
          navigate(destination);
        }, IMPORT_WARNING_DELAY_MS);
      }
    } catch (error) {
      setActionError(describeFlowdocImportError(error));
    } finally {
      setImporting(false);
    }
  }

  function beginRename(document: DocumentSummary) {
    cancelRenameRef.current = false;
    setRenaming({ id: document.id, value: document.title });
  }

  function cancelRename() {
    cancelRenameRef.current = true;
    setRenaming(null);
  }

  async function commitRename() {
    if (!renaming) {
      return;
    }

    const { id, value } = renaming;
    setRenaming(null);

    if (cancelRenameRef.current) {
      cancelRenameRef.current = false;
      return;
    }

    const title = value.trim();
    const current = documents?.find((document) => document.id === id);
    if (!title || !current || current.title === title) {
      return;
    }

    setBusyId(id);
    setActionError(null);
    try {
      const updated = await renameDocument(id, title);
      setDocuments((previous) =>
        previous
          ? previous.map((document) => (document.id === id ? updated : document))
          : previous,
      );
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(document: DocumentSummary) {
    const confirmed = window.confirm(
      `Delete “${document.title || 'Untitled document'}”? This cannot be undone.`,
    );
    if (!confirmed) {
      return;
    }

    setBusyId(document.id);
    setActionError(null);
    try {
      await deleteDocument(document.id);
      setDocuments((previous) =>
        previous ? previous.filter((entry) => entry.id !== document.id) : previous,
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setDocuments((previous) =>
          previous ? previous.filter((entry) => entry.id !== document.id) : previous,
        );
      } else {
        setActionError(getErrorMessage(error));
      }
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="app-shell">
      <header className="site-header">
        <Link to="/" className="brand">
          <span className="brand-mark" aria-hidden="true">
            L
          </span>
          <span>
            <span className="brand-name">Lexical Collab</span>
            <span className="brand-tagline">A tiny collaborative writing sandbox</span>
          </span>
        </Link>
        <div className="header-actions">
          <Link className="button" to="/templates">
            New from template
          </Link>
          <button
            type="button"
            className="button button-primary"
            onClick={handleCreate}
            disabled={creating || !bucket}
          >
            {creating ? 'Creating…' : 'New document'}
          </button>
          <button
            type="button"
            className="button"
            ref={importToggleRef}
            onClick={() => setImportPanelOpen((open) => !open)}
            disabled={!bucket || importing}
            aria-expanded={importPanelOpen}
            aria-controls="flowdoc-import-panel"
          >
            Import .flowdoc
          </button>
        </div>

        {importPanelOpen ? (
          <div
            id="flowdoc-import-panel"
            className="flowdoc-panel"
            role="group"
            aria-label="Import FlowDoc"
            onKeyDown={handleImportPanelKeyDown}
          >
            <label className="flowdoc-field">
              <span>FlowDoc file</span>
              <input
                type="file"
                accept={FLOWDOC_IMPORT_ACCEPT}
                onChange={handleImportFileChange}
                autoFocus
              />
            </label>
            <label className="flowdoc-field">
              <span>Key (optional)</span>
              <input
                type="text"
                value={importKey}
                onChange={(event) => setImportKey(event.target.value)}
                placeholder="contracts/msa-2026"
                aria-label="Destination key (optional)"
              />
            </label>
            <label className="flowdoc-field">
              <span>Title (optional)</span>
              <input
                type="text"
                value={importTitle}
                onChange={(event) => setImportTitle(event.target.value)}
                placeholder="Master services agreement"
                maxLength={200}
                aria-label="Document title (optional)"
              />
            </label>
            <label className="flowdoc-choice">
              <input
                type="checkbox"
                checked={importIncludeHistory}
                onChange={(event) => setImportIncludeHistory(event.target.checked)}
              />
              <span className="flowdoc-choice-copy">
                <strong>Include history</strong>
                <span>Restore version history when the archive has it.</span>
              </span>
            </label>
            <div className="flowdoc-panel-actions">
              <button
                type="button"
                className="button button-small button-primary"
                onClick={() => void handleImportFlowdoc()}
                disabled={importing || importFile === null || pendingNavigation}
              >
                {importing ? 'Importing…' : 'Import'}
              </button>
              <button
                type="button"
                className="button button-small button-quiet"
                onClick={closeImportPanel}
                disabled={importing}
              >
                Close
              </button>
            </div>
          </div>
        ) : null}
      </header>

      <main className="page">
        <div className="page-heading">
          <div>
            <h1>Documents</h1>
            <p className="muted">
              Open a document to start editing together, or create a fresh one.
            </p>
          </div>
          {documents !== null && documents.length > 0 ? (
            <span className="count-pill">
              {documents.length} {documents.length === 1 ? 'document' : 'documents'}
            </span>
          ) : null}
        </div>

        <div className="bucket-controls" aria-label="Bucket and prefix filters">
          <label className="bucket-field">
            <span>Bucket</span>
            <select
              value={bucket}
              onChange={(event) => {
                setBucket(event.target.value);
                setPrefix('');
                setPrefixDraft('');
              }}
              disabled={buckets === null || buckets.length === 0}
            >
              {buckets === null ? (
                <option value="">Loading…</option>
              ) : buckets.length === 0 ? (
                <option value="">No buckets</option>
              ) : (
                buckets.map((entry) => (
                  <option key={entry.name} value={entry.name}>
                    {entry.displayName ?? entry.name}
                  </option>
                ))
              )}
            </select>
          </label>
          <form
            className="prefix-form"
            onSubmit={(event) => {
              event.preventDefault();
              setPrefix(prefixDraft.trim());
            }}
          >
            <label className="bucket-field">
              <span>Prefix</span>
              <input
                value={prefixDraft}
                onChange={(event) => setPrefixDraft(event.target.value)}
                placeholder="contracts/2026/"
                aria-label="Document prefix filter"
              />
            </label>
            <button type="submit" className="button button-small">
              Filter
            </button>
            {prefix !== '' ? (
              <button
                type="button"
                className="button button-quiet button-small"
                onClick={() => {
                  setPrefix('');
                  setPrefixDraft('');
                }}
              >
                Clear
              </button>
            ) : null}
          </form>
        </div>

        {actionError ? (
          <div className="banner banner-error" role="alert">
            <span>{actionError}</span>
            <button
              type="button"
              className="banner-dismiss"
              onClick={() => setActionError(null)}
              aria-label="Dismiss error"
            >
              ×
            </button>
          </div>
        ) : null}

        {notice ? (
          <div className="banner banner-info" role="status">
            <span>{notice}</span>
            <button
              type="button"
              className="banner-dismiss"
              onClick={() => setNotice(null)}
              aria-label="Dismiss message"
            >
              ×
            </button>
          </div>
        ) : null}

        {loadError ? (
          <div className="banner banner-error" role="alert">
            <span>
              Could not load documents. {loadError}
            </span>
            <button
              type="button"
              className="button button-small"
              onClick={() => window.location.reload()}
            >
              Retry
            </button>
          </div>
        ) : null}

        {documents === null && !loadError ? (
          <div className="document-list" aria-busy="true" aria-label="Loading documents">
            {[0, 1, 2].map((index) => (
              <div className="document-row document-row-skeleton" key={index}>
                <div className="skeleton-line skeleton-title" />
                <div className="skeleton-line skeleton-meta" />
              </div>
            ))}
          </div>
        ) : null}

        {documents !== null && documents.length === 0 ? (
          <div className="empty-state">
            <div className="empty-icon" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <h2>No documents yet</h2>
            <p className="muted">
              Create your first document and share the link with a collaborator. Edits sync
              live while you both have it open.
            </p>
            <div className="inline-actions">
              <button
                type="button"
                className="button button-primary"
                onClick={handleCreate}
                disabled={creating || !bucket}
              >
                {creating ? 'Creating…' : 'Create a document'}
              </button>
              <Link className="button" to="/templates">
                Start from a template
              </Link>
            </div>
          </div>
        ) : null}

        {documents !== null && documents.length > 0 ? (
          <div className="document-list">
            {documents.map((document) => {
              const isRenaming = renaming?.id === document.id;
              const isBusy = busyId === document.id;

              return (
                <article
                  className={`document-row${isBusy ? ' is-busy' : ''}`}
                  key={document.id}
                >
                  <div className="document-main">
                    {isRenaming ? (
                      <input
                        className="inline-title-input"
                        value={renaming.value}
                        onChange={(event) =>
                          setRenaming({ id: document.id, value: event.target.value })
                        }
                        onBlur={() => void commitRename()}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.currentTarget.blur();
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            cancelRename();
                          }
                        }}
                        maxLength={200}
                        autoFocus
                        aria-label={`Rename ${document.title || 'document'}`}
                      />
                    ) : (
                      <Link className="document-title" to={`/doc/${document.id}`}>
                        {document.title || 'Untitled document'}
                      </Link>
                    )}
                    <span className="document-address" title="Bucket and key">
                      {document.address}
                    </span>
                    <span className="document-meta">
                      Updated {formatRelativeTime(document.updatedAt)}
                    </span>
                  </div>

                  <div className="document-actions">
                    <button
                      type="button"
                      className="button button-quiet button-small"
                      onClick={() => beginRename(document)}
                      disabled={isBusy || isRenaming}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      className="button button-danger-quiet button-small"
                      onClick={() => void handleDelete(document)}
                      disabled={isBusy}
                    >
                      {isBusy ? 'Working…' : 'Delete'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : null}
      </main>
    </div>
  );
}
