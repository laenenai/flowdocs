import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ApiError,
  createDocument,
  listDocuments,
  type DocumentSummary,
} from '../api/client';
import { TemplateGallery } from '../components/TemplateGallery';

/** Pulls the server's own message out of an ApiError body when it has one. */
function serverMessage(body: unknown): string | null {
  if (typeof body === 'object' && body !== null) {
    const message = (body as { error?: unknown }).error;
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
  }
  return null;
}

/** Turns any failure into a sentence a person can read and act on. */
function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return 'The server could not be reached.';
    }
    if (error.status === 401 || error.status === 403) {
      return 'You do not have access to these documents.';
    }
    return serverMessage(error.body) ?? `The server answered ${error.status}.`;
  }
  return 'Something went wrong. Please try again.';
}

/**
 * The documents home: the list from the BFF plus the "New document" action.
 * Load failures and create failures are separate states — the list breaking
 * must not break creating, and vice versa.
 */
export function DocumentsPage() {
  const navigate = useNavigate();
  const [documents, setDocuments] = useState<DocumentSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [titleDraft, setTitleDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [galleryOpen, setGalleryOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;

    listDocuments()
      .then((list) => {
        if (!cancelled) {
          setDocuments(list);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(describeError(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [loadAttempt]);

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) {
      return;
    }
    const title = titleDraft.trim();
    if (title === '') {
      setCreateError('Enter a title for the new document.');
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      const created = await createDocument(title);
      navigate(`/doc/${created.id}`);
    } catch (error: unknown) {
      setCreateError(`Could not create the document. ${describeError(error)}`);
      setCreating(false);
    }
  }

  return (
    <main className="page">
      <div className="page-heading">
        <div>
          <h1>Documents</h1>
          <p className="muted">
            Open a document, start from a template, or start blank.
          </p>
        </div>
        <div className="page-heading-actions">
          {documents !== null && documents.length > 0 ? (
            <span className="count-pill">
              {documents.length}{' '}
              {documents.length === 1 ? 'document' : 'documents'}
            </span>
          ) : null}
          <button
            type="button"
            className="button button-primary"
            onClick={() => setGalleryOpen(true)}
          >
            New from template
          </button>
          <Link className="button" to="/templates/new">
            New template
          </Link>
        </div>
      </div>

      {galleryOpen ? (
        <TemplateGallery
          onClose={() => setGalleryOpen(false)}
          onCreated={(document) => navigate(`/doc/${document.id}`)}
        />
      ) : null}

      <form
        className="new-document-form"
        aria-label="New blank document"
        onSubmit={handleCreate}
      >
        <label className="field" htmlFor="new-document-title">
          <span>Title</span>
          <input
            id="new-document-title"
            type="text"
            value={titleDraft}
            onChange={(event) => setTitleDraft(event.target.value)}
            placeholder="Sprint notes"
            maxLength={200}
          />
        </label>
        <button
          type="submit"
          className="button"
          disabled={creating}
        >
          {creating ? 'Creating…' : 'New blank document'}
        </button>
      </form>
      <p className="muted new-document-hint">
        Blank documents have no sections. Use <strong>New from template</strong>{' '}
        for a sectioned document with requirements.
      </p>

      {createError ? (
        <div className="banner banner-error" role="alert">
          {createError}
        </div>
      ) : null}

      {loadError ? (
        <div className="banner banner-error" role="alert">
          <span>Could not load documents. {loadError}</span>
          <button
            type="button"
            className="button button-small"
            onClick={() => {
              setLoadError(null);
              setLoadAttempt((attempt) => attempt + 1);
            }}
          >
            Retry
          </button>
        </div>
      ) : null}

      {documents === null && loadError === null ? (
        <div className="loading-panel" aria-busy="true">
          Loading documents…
        </div>
      ) : null}

      {documents !== null && documents.length === 0 ? (
        <div className="empty-state">
          <h2>No documents yet</h2>
          <p className="muted">
            Create your first document with the form above — it opens right
            away.
          </p>
        </div>
      ) : null}

      {documents !== null && documents.length > 0 ? (
        <ul className="document-list">
          {documents.map((document) => (
            <li className="document-row" key={document.id}>
              <div className="document-main">
                <Link className="document-title" to={`/doc/${document.id}`}>
                  {document.title === '' ? 'Untitled document' : document.title}
                </Link>
                <span className="document-meta">
                  Updated {document.updatedAt}
                </span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </main>
  );
}
