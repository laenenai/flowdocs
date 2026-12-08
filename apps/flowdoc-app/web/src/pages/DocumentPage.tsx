import { useCallback, useEffect, useState } from 'react';
import { CollaborativeEditor, type EditorStatus } from 'flowdoc';
import { Link, useLocation, useParams } from 'react-router-dom';
import {
  ApiError,
  getAppConfig,
  getDocument,
  type AppConfig,
  type DocumentSummary,
} from '../api/client';
import { loginURL, useAuth, type SessionUser } from '../auth/AuthProvider';
import { useCollabToken } from '../hooks/useCollabToken';

const STATUS_LABEL: Record<EditorStatus, string> = {
  connecting: 'Connecting',
  connected: 'Connected',
  disconnected: 'Disconnected',
  unauthorized: 'Authentication failed',
};

type LoadedDocument = {
  summary: DocumentSummary;
  config: AppConfig;
};

function describeLoadError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404) {
      return 'This document does not exist or may have been deleted.';
    }
    if (error.status === 403) {
      return 'You do not have permission to open this document.';
    }
    if (error.status === 0) {
      return 'The server could not be reached. Check your connection and try again.';
    }
    return `The server answered ${error.status}. Please try again.`;
  }
  return 'Something went wrong while opening the document. Please try again.';
}

function BackToDocuments() {
  return (
    <Link className="document-back-link" to="/">
      <span aria-hidden="true">←</span> Back to documents
    </Link>
  );
}

function DocumentNotFound() {
  return (
    <main className="page document-page">
      <BackToDocuments />
      <div className="empty-state document-empty-state">
        <h1>Document not found</h1>
        <p>The document link is incomplete or no longer valid.</p>
      </div>
    </main>
  );
}

function DocumentWorkspace({ id, user }: { id: string; user: SessionUser }) {
  const location = useLocation();
  const [loaded, setLoaded] = useState<LoadedDocument | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [status, setStatus] = useState<EditorStatus>('connecting');
  const [editorError, setEditorError] = useState<string | null>(null);
  const { token, error: tokenError, refresh } = useCollabToken(id);

  useEffect(() => {
    let active = true;
    setLoaded(null);
    setLoadError(null);

    Promise.all([getDocument(id), getAppConfig()])
      .then(([summary, config]) => {
        if (active) {
          setLoaded({ summary, config });
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setLoadError(error);
        }
      });

    return () => {
      active = false;
    };
  }, [id]);

  const handleEditorError = useCallback((error: Error) => {
    setEditorError(error.message);
  }, []);

  const currentPath = location.pathname + location.search + location.hash;
  const unauthorized =
    (tokenError instanceof ApiError && tokenError.status === 401) ||
    (loadError instanceof ApiError && loadError.status === 401);

  if (loadError !== null) {
    return (
      <main className="page document-page">
        <BackToDocuments />
        <div className="banner banner-error document-load-error" role="alert">
          <h1>Could not open this document</h1>
          <p>{describeLoadError(loadError)}</p>
          {unauthorized ? (
            <a className="error-action-link" href={loginURL(currentPath)}>
              Sign in again
            </a>
          ) : null}
          <Link className="button" to="/">
            Back to documents
          </Link>
        </div>
      </main>
    );
  }

  if (loaded === null) {
    return (
      <main className="page document-page">
        <BackToDocuments />
        <div className="loading-panel" aria-busy="true">
          Loading document…
        </div>
      </main>
    );
  }

  return (
    <main className="page document-page">
      <div className="document-toolbar">
        <BackToDocuments />
        <span
          className={`status-badge status-${status}`}
          role="status"
          aria-live="polite"
        >
          <span className="status-dot" aria-hidden="true" />
          {STATUS_LABEL[status]}
        </span>
      </div>

      <header className="document-heading">
        <h1>{loaded.summary.title || 'Untitled document'}</h1>
      </header>

      {tokenError !== null ? (
        <div className="banner banner-error" role="alert">
          <div>
            <strong>
              {unauthorized
                ? 'Your session has expired or is no longer valid.'
                : 'Could not authenticate the collaborative editor.'}
            </strong>{' '}
            {!unauthorized ? tokenError.message : null}
            {unauthorized ? (
              <>
                {' '}
                <a
                  className="error-action-link"
                  href={loginURL(currentPath)}
                >
                  Sign in again
                </a>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {editorError !== null ? (
        <div className="banner banner-error" role="alert">
          <span>Editor connection error: {editorError}</span>
        </div>
      ) : null}

      <section className="document-editor" aria-label="Document editor">
        {token !== null ? (
          <CollaborativeEditor
            documentId={id}
            collabUrl={loaded.config.collabUrl}
            accessToken={token}
            refreshAccessToken={refresh}
            user={{ name: user.name, color: user.color }}
            onStatusChange={setStatus}
            onError={handleEditorError}
            placeholder="Start writing…"
            className="app-collaborative-editor"
          />
        ) : tokenError === null ? (
          <div className="loading-panel document-token-loading" aria-busy="true">
            Preparing secure editing session…
          </div>
        ) : (
          <div className="editor-unavailable">
            The editor is unavailable until the connection can be authenticated.
          </div>
        )}
      </section>
    </main>
  );
}

export function DocumentPage() {
  const { id } = useParams<{ id: string }>();
  const { user } = useAuth();

  if (!id) {
    return <DocumentNotFound />;
  }
  if (!user) {
    return null;
  }

  return <DocumentWorkspace key={id} id={id} user={user} />;
}
