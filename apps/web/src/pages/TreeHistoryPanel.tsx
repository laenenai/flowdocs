import {useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {Link} from 'react-router-dom';
import {
  ApiError,
  getErrorMessage,
  getTreeVersion,
  listTreeHistory,
  restoreTreeVersion,
  type ProjectedDocumentTreeSnapshot,
  type TreeHistoryVersion,
  type TreeVersionDetail,
} from '../api';
import {formatRelativeTime} from '../time';
import {appendHistoryPage, isTreeVersionRestoreAvailable, outlineRows, versionMarks} from '../tree';

type Props = {
  treeId: string;
  currentVersion: number;
  currentSnapshot: ProjectedDocumentTreeSnapshot;
  open: boolean;
  onClose: () => void;
  onRestored: () => void;
};

function restoreErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.status === 409) {
    const body = error.body;
    if (body !== null && typeof body === 'object') {
      const {code, details} = body as {code?: unknown; details?: unknown};
      if (code === 'TreeVersionConflict') {
        return 'The tree changed; refresh and try again.';
      }
      if (
        code === 'TreeRestoreMissingContent' &&
        details !== null &&
        typeof details === 'object'
      ) {
        const ids = (details as {missingContentDocumentIds?: unknown})
          .missingContentDocumentIds;
        if (Array.isArray(ids)) {
          const missingIds = ids.filter((id): id is string => typeof id === 'string');
          return `Some section content no longer exists. Missing content document ids: ${missingIds.join(', ')}`;
        }
      }
    }
  }
  return getErrorMessage(error);
}

function actorName(version: TreeHistoryVersion | TreeVersionDetail): string {
  return version.actor?.name ?? 'System';
}

export function TreeHistoryPanel({
  treeId,
  currentVersion,
  currentSnapshot,
  open,
  onClose,
  onRestored,
}: Props) {
  const [versions, setVersions] = useState<TreeHistoryVersion[] | null>(null);
  const [nextBeforeVersion, setNextBeforeVersion] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [detail, setDetail] = useState<TreeVersionDetail | null>(null);
  const [selectedLoading, setSelectedLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const selectionRequestRef = useRef(0);
  const historyRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    ++selectionRequestRef.current;
    const request = ++historyRequestRef.current;
    if (!open) {
      return;
    }

    let cancelled = false;
    setVersions(null);
    setNextBeforeVersion(null);
    setLoadingOlder(false);
    setListError(null);
    setSelectedVersion(null);
    setDetail(null);
    setSelectedLoading(false);
    setActionError(null);

    listTreeHistory(treeId)
      .then((page) => {
        if (!cancelled && historyRequestRef.current === request) {
          setVersions(
            page.versions
              .slice()
              .sort((left, right) => right.treeVersion - left.treeVersion),
          );
          setNextBeforeVersion(page.nextBeforeVersion);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && historyRequestRef.current === request) {
          setListError(getErrorMessage(error));
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, treeId]);

  async function loadOlderVersions() {
    if (versions === null || nextBeforeVersion === null || loadingOlder) {
      return;
    }
    const request = ++historyRequestRef.current;
    const currentPage = {versions, nextBeforeVersion};
    setLoadingOlder(true);
    setListError(null);
    try {
      const page = await listTreeHistory(treeId, {
        beforeVersion: nextBeforeVersion,
      });
      if (mountedRef.current && historyRequestRef.current === request) {
        const next = appendHistoryPage(currentPage, page);
        setVersions(next.versions);
        setNextBeforeVersion(next.nextBeforeVersion);
      }
    } catch (error) {
      if (mountedRef.current && historyRequestRef.current === request) {
        setListError(getErrorMessage(error));
      }
    } finally {
      if (mountedRef.current && historyRequestRef.current === request) {
        setLoadingOlder(false);
      }
    }
  }

  async function selectVersion(version: number) {
    const request = ++selectionRequestRef.current;
    setSelectedVersion(version);
    setDetail(null);
    setSelectedLoading(true);
    setActionError(null);
    try {
      const next = await getTreeVersion(treeId, version);
      if (mountedRef.current && selectionRequestRef.current === request) {
        setDetail(next);
      }
    } catch (error) {
      if (mountedRef.current && selectionRequestRef.current === request) {
        setActionError(getErrorMessage(error));
      }
    } finally {
      if (mountedRef.current && selectionRequestRef.current === request) {
        setSelectedLoading(false);
      }
    }
  }

  async function restore() {
    if (detail === null || restoring || !isTreeVersionRestoreAvailable(detail)) {
      return;
    }
    const version = detail.treeVersion;
    const confirmed = window.confirm(
      `Restore structure from version ${version}? Structure, order, and labels will change. Section content is preserved; the current template and current permissions remain in force. Re-added historical sections remain unavailable to non-owners. Erased content is never restored.`,
    );
    if (!confirmed) {
      return;
    }

    setRestoring(true);
    setActionError(null);
    try {
      await restoreTreeVersion(treeId, version, currentVersion);
      const request = ++historyRequestRef.current;
      setLoadingOlder(false);
      try {
        const page = await listTreeHistory(treeId);
        if (mountedRef.current && historyRequestRef.current === request) {
          setVersions(
            page.versions
              .slice()
              .sort((left, right) => right.treeVersion - left.treeVersion),
          );
          setNextBeforeVersion(page.nextBeforeVersion);
        }
      } catch (error) {
        if (mountedRef.current && historyRequestRef.current === request) {
          setActionError(
            `Restored the structure, but could not refresh history. ${getErrorMessage(error)}`,
          );
        }
      }
      onRestored();
    } catch (error) {
      if (mountedRef.current) {
        setActionError(restoreErrorMessage(error));
      }
    } finally {
      if (mountedRef.current) {
        setRestoring(false);
      }
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !restoring) {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex="0"]',
    ) ?? []);
    if (focusable.length === 0) return;
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  if (!open) {
    return null;
  }

  const marks = detail === null ? null : versionMarks(detail.diff);
  const unavailable = detail !== null && !isTreeVersionRestoreAvailable(detail);
  const currentById = new Map(
    currentSnapshot.nodes.map((node) => [node.id, node]),
  );
  const removed = detail?.diff.removed.map((id) => ({
    id,
    label: currentById.get(id)?.label ?? id,
  }));

  return (
    <div
      className="tree-history-backdrop"
      role="presentation"
      onMouseDown={onClose}
      onKeyDown={handleKeyDown}
    >
      <section
        ref={dialogRef}
        id="tree-history-panel"
        className="tree-history-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tree-history-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="tree-history-header">
          <div>
            <h2 id="tree-history-title">Structure history</h2>
            <p>Preview historical structure and restore it without replacing content.</p>
          </div>
          <button
            type="button"
            className="tree-history-close"
            aria-label="Close structure history"
            onClick={onClose}
            disabled={restoring}
            autoFocus
          >
            ×
          </button>
        </header>

        {actionError !== null ? (
          <div className="banner banner-error" role="alert">
            <span>{actionError}</span>
          </div>
        ) : null}

        <div className="tree-history-body">
          <div className="tree-history-versions" aria-busy={versions === null}>
            {listError !== null ? (
              <p className="muted">Could not load history. {listError}</p>
            ) : null}
            {versions === null && listError === null ? (
              <p className="muted">Loading history…</p>
            ) : null}
            {versions?.length === 0 ? (
              <p className="muted">No versions recorded yet.</p>
            ) : null}
            {versions?.map((version) => (
              <button
                type="button"
                className={`tree-history-version${
                  selectedVersion === version.treeVersion ? ' is-selected' : ''
                }`}
                key={version.treeVersion}
                onClick={() => void selectVersion(version.treeVersion)}
                aria-pressed={selectedVersion === version.treeVersion}
              >
                <span className="tree-history-version-top">
                  <strong>Version {version.treeVersion}</strong>
                  <span className="tree-history-source">{version.source}</span>
                </span>
                <span className="tree-history-version-meta">
                  {actorName(version)} ·{' '}
                  <time dateTime={version.createdAt}>
                    {formatRelativeTime(version.createdAt)}
                  </time>
                </span>
                <span className="tree-history-summary">{version.summary}</span>
              </button>
            ))}
            {versions !== null && nextBeforeVersion !== null ? (
              <button
                type="button"
                className="button button-small"
                onClick={() => void loadOlderVersions()}
                disabled={loadingOlder || restoring}
              >
                {loadingOlder ? 'Loading older versions…' : 'Load older versions'}
              </button>
            ) : null}
          </div>

          <div className="tree-history-preview">
            {selectedLoading ? <p className="muted">Loading version…</p> : null}
            {!selectedLoading && detail === null ? (
              <p className="muted">
                Select a version to preview its structure and restore it.
              </p>
            ) : null}
            {detail !== null && marks !== null ? (
              <>
                <p className="tree-history-banner" role="status">
                  Showing structure from version {detail.treeVersion}. Content and
                  permissions are current.
                </p>
                <div className="tree-history-preview-head">
                  <div>
                    <strong>
                      {actorName(detail)} · {formatRelativeTime(detail.createdAt)}
                    </strong>
                    <span>{detail.source}</span>
                  </div>
                  {unavailable ? (
                    <span className="tree-history-content-erased" role="status">
                      {detail.contentStatus === 'erased' ? 'Content erased' : 'Activity expired'} — no restore is available.
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="button button-primary tree-history-restore"
                      onClick={() => void restore()}
                      disabled={restoring}
                    >
                      {restoring ? 'Restoring…' : 'Restore this version'}
                    </button>
                  )}
                </div>

                <ol className="tree-history-outline" aria-label="Historical outline">
                  {outlineRows(detail.snapshot.nodes).map(({node, depth}) => (
                    <li
                      className="tree-history-node"
                      key={node.id}
                      style={{paddingLeft: `${depth * 16}px`}}
                    >
                      <div className="tree-history-node-main">
                        <span className="tree-history-node-label">{node.label}</span>
                        <span className="tree-history-marks">
                          {marks.added.has(node.id) ? (
                            <span className="tree-history-marker is-added">Added</span>
                          ) : null}
                          {marks.moved.has(node.id) ? (
                            <span className="tree-history-marker is-moved">Moved</span>
                          ) : null}
                          {marks.renamed.has(node.id) ? (
                            <span className="tree-history-marker is-renamed">Renamed</span>
                          ) : null}
                        </span>
                      </div>
                      {unavailable || node.contentDocumentId === null ? null : (
                        <Link
                          className="tree-history-content-link"
                          to={`/doc/${node.contentDocumentId}`}
                        >
                          Open current content
                        </Link>
                      )}
                    </li>
                  ))}
                </ol>

                {removed !== undefined && removed.length > 0 ? (
                  <section className="tree-history-removed">
                    <h3>Removed from the current tree</h3>
                    <span className="tree-history-marker is-removed">Removed</span>
                    <ul>
                      {removed.map(({id, label}) => (
                        <li key={id}>{label}</li>
                      ))}
                    </ul>
                  </section>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
      </section>
    </div>
  );
}
