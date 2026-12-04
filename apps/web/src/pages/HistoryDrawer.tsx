import {useEffect, useState} from 'react';
import {
  getErrorMessage,
  getHistoryVersion,
  listDocumentHistory,
  restoreHistoryVersion,
  type HistoryVersionDetail,
  type HistoryVersionSummary,
} from '../api';

type Props = {
  documentId: string;
  onClose: () => void;
  onRestored: () => void;
};

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function actorLabel(version: HistoryVersionSummary): string {
  const names = [...new Set(version.actors.map((item) => item.name))];
  return names.length > 0 ? names.join(', ') : version.actor.name;
}

export function HistoryDrawer({
  documentId,
  onClose,
  onRestored,
}: Props) {
  const [versions, setVersions] = useState<HistoryVersionSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [selected, setSelected] = useState<HistoryVersionDetail | null>(null);
  const [selectedLoading, setSelectedLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setVersions(null);
    setListError(null);
    listDocumentHistory(documentId)
      .then((next) => {
        if (!cancelled) {
          setVersions(next);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setListError(getErrorMessage(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [documentId]);

  async function selectVersion(version: HistoryVersionSummary) {
    setSelectedLoading(true);
    setActionError(null);
    try {
      setSelected(await getHistoryVersion(documentId, version.id));
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setSelectedLoading(false);
    }
  }

  async function restore() {
    if (!selected || restoring) {
      return;
    }
    const confirmed = window.confirm(
      `Restore the document to the version from ${formatTime(
        selected.createdAt,
      )}? The current content will be replaced; it remains in history.`,
    );
    if (!confirmed) {
      return;
    }
    setRestoring(true);
    setActionError(null);
    try {
      await restoreHistoryVersion(documentId, selected.id);
      onRestored();
    } catch (error) {
      setActionError(getErrorMessage(error));
    } finally {
      setRestoring(false);
    }
  }

  return (
    <div className="history-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        aria-label="Document history"
        className="history-panel"
        onMouseDown={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="history-header">
          <div>
            <h2>History</h2>
            <p>Who changed the document, when, and what changed.</p>
          </div>
          <button
            aria-label="Close history"
            className="history-close"
            onClick={onClose}
            type="button"
          >
            ×
          </button>
        </header>

        {actionError ? (
          <div className="banner banner-error" role="alert">
            <span>{actionError}</span>
          </div>
        ) : null}

        <div className="history-body">
          <div className="history-list" aria-busy={versions === null}>
            {listError ? (
              <p className="muted">Could not load history. {listError}</p>
            ) : null}
            {versions === null && !listError ? (
              <p className="muted">Loading history…</p>
            ) : null}
            {versions?.length === 0 ? (
              <p className="muted">No versions recorded yet.</p>
            ) : null}
            {versions?.map((version) => (
              <button
                className={`history-item${
                  selected?.id === version.id ? ' is-selected' : ''
                }`}
                key={version.id}
                onClick={() => void selectVersion(version)}
                type="button"
              >
                <span className="history-item-top">
                  <strong>{actorLabel(version)}</strong>
                  <time dateTime={version.createdAt}>
                    {formatTime(version.createdAt)}
                  </time>
                </span>
                <span className="history-item-summary">{version.summary}</span>
              </button>
            ))}
          </div>

          <div className="history-preview">
            {selectedLoading ? <p className="muted">Loading version…</p> : null}
            {!selectedLoading && !selected ? (
              <p className="muted">
                Select a version to preview its Markdown and restore it.
              </p>
            ) : null}
            {selected ? (
              <>
                <div className="history-preview-head">
                  <div>
                    <strong>{actorLabel(selected)}</strong>
                    <span className="muted">
                      {formatTime(selected.createdAt)} · {selected.summary}
                    </span>
                  </div>
                  <button
                    className="button button-primary"
                    disabled={restoring}
                    onClick={() => void restore()}
                    type="button"
                  >
                    {restoring ? 'Restoring…' : 'Restore this version'}
                  </button>
                </div>
                <pre className="history-markdown">
                  {selected.markdown || '(empty document)'}
                </pre>
              </>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
