import { useCallback, useEffect, useState } from 'react';

import { ApiError } from '../api/client';
import {
  describeHistoryError,
  getContentVersion,
  getTreeVersion,
  listContentHistory,
  listTreeHistory,
  restoreContentVersion,
  restoreTreeVersion,
  type ContentHistoryVersion,
  type ContentVersionDetail,
  type TreeHistoryVersion,
  type TreeVersionDetail,
} from '../api/history';

export type HistoryPanelProps = {
  /** The tree container id. */
  documentId: string;
  /** The current tree version, used as the restore If-Match base. */
  treeVersion: number;
  /** The selected section's content document, or null when none is selected. */
  contentDocumentId: string | null;
  /** Whether the caller may restore section content (canonical edit). */
  canRestoreContent: boolean;
  /** Whether the caller is the tree owner (tree history is owner-only). */
  isTreeOwner: boolean;
  /** Called after section content is restored; remount/refresh the editor. */
  onContentRestored: () => void | Promise<void>;
  /** Called after the tree structure is restored. */
  onTreeRestored: () => void | Promise<void>;
  /** Called when a stale/conflict response means the page must reload. */
  onRefreshRequired: () => void | Promise<void>;
};

function versionLabel(actor: { name: string } | null, summary: string): string {
  return actor === null ? summary : `${actor.name}: ${summary}`;
}

function diffSummary(detail: TreeVersionDetail): string {
  const diff = detail.diff;
  const parts = [
    diff.added.length > 0 ? `${diff.added.length} added` : null,
    diff.removed.length > 0 ? `${diff.removed.length} removed` : null,
    diff.moved.length > 0 ? `${diff.moved.length} moved` : null,
    diff.renamed.length > 0 ? `${diff.renamed.length} renamed` : null,
    diff.contentChanged.length > 0
      ? `${diff.contentChanged.length} content changed`
      : null,
    diff.templateChanged ? 'template changed' : null,
    diff.policyChanged.length > 0 ? `${diff.policyChanged.length} policy` : null,
    diff.capabilitiesChanged.length > 0
      ? `${diff.capabilitiesChanged.length} permissions`
      : null,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? 'No structural difference from the current tree.' : parts.join(' · ');
}

export function HistoryPanel({
  documentId,
  treeVersion,
  contentDocumentId,
  canRestoreContent,
  isTreeOwner,
  onContentRestored,
  onTreeRestored,
  onRefreshRequired,
}: HistoryPanelProps) {
  const [contentVersions, setContentVersions] = useState<ContentHistoryVersion[]>([]);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentPreview, setContentPreview] = useState<ContentVersionDetail | null>(null);
  const [contentPreviewError, setContentPreviewError] = useState<string | null>(null);
  const [restoringContent, setRestoringContent] = useState(false);

  const [treeVersions, setTreeVersions] = useState<TreeHistoryVersion[]>([]);
  const [treeNextBefore, setTreeNextBefore] = useState<number | null>(null);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [treePreview, setTreePreview] = useState<TreeVersionDetail | null>(null);
  const [treePreviewError, setTreePreviewError] = useState<string | null>(null);
  const [restoringTree, setRestoringTree] = useState(false);

  useEffect(() => {
    let active = true;
    setContentVersions([]);
    setContentPreview(null);
    setContentError(null);
    setContentPreviewError(null);
    if (contentDocumentId === null) return () => {
      active = false;
    };
    setContentLoading(true);
    listContentHistory(contentDocumentId)
      .then((versions) => {
        if (active) setContentVersions(versions);
      })
      .catch((error: unknown) => {
        if (active) setContentError(describeHistoryError(error));
      })
      .finally(() => {
        if (active) setContentLoading(false);
      });
    return () => {
      active = false;
    };
  }, [contentDocumentId]);

  const loadTreePage = useCallback(
    async (beforeVersion?: number): Promise<void> => {
      if (!isTreeOwner) return;
      setTreeLoading(true);
      setTreeError(null);
      try {
        const page = await listTreeHistory(documentId, {
          ...(beforeVersion === undefined ? {} : { beforeVersion }),
        });
        setTreeVersions((current) =>
          beforeVersion === undefined ? page.versions : [...current, ...page.versions],
        );
        setTreeNextBefore(page.nextBeforeVersion);
      } catch (error: unknown) {
        setTreeError(describeHistoryError(error));
      } finally {
        setTreeLoading(false);
      }
    },
    [documentId, isTreeOwner],
  );

  useEffect(() => {
    setTreeVersions([]);
    setTreeNextBefore(null);
    setTreePreview(null);
    setTreePreviewError(null);
    if (!isTreeOwner) return;
    void loadTreePage();
  }, [loadTreePage, isTreeOwner, treeVersion]);

  async function previewContent(version: ContentHistoryVersion): Promise<void> {
    if (contentDocumentId === null) return;
    setContentPreviewError(null);
    setContentPreview(null);
    try {
      setContentPreview(await getContentVersion(contentDocumentId, version.id));
    } catch (error: unknown) {
      setContentPreviewError(describeHistoryError(error));
    }
  }

  async function restoreContent(version: ContentHistoryVersion): Promise<void> {
    if (contentDocumentId === null || restoringContent) return;
    setRestoringContent(true);
    setContentError(null);
    try {
      await restoreContentVersion(contentDocumentId, version.id);
      await onContentRestored();
    } catch (error: unknown) {
      setContentError(describeHistoryError(error));
    } finally {
      setRestoringContent(false);
    }
  }

  async function previewTree(version: TreeHistoryVersion): Promise<void> {
    setTreePreviewError(null);
    setTreePreview(null);
    try {
      setTreePreview(await getTreeVersion(documentId, version.treeVersion));
    } catch (error: unknown) {
      setTreePreviewError(describeHistoryError(error));
    }
  }

  async function restoreTree(version: { treeVersion: number }): Promise<void> {
    if (restoringTree) return;
    setRestoringTree(true);
    setTreeError(null);
    try {
      await restoreTreeVersion(documentId, version.treeVersion, treeVersion);
      await onTreeRestored();
    } catch (error: unknown) {
      setTreeError(describeHistoryError(error));
      if (error instanceof ApiError && (error.status === 409 || error.status === 428)) {
        await onRefreshRequired();
      }
    } finally {
      setRestoringTree(false);
    }
  }

  return (
    <section className="history-panel" aria-label="History">
      <section className="history-column" aria-label="Section history">
        <h2>Section history</h2>
        {contentDocumentId === null ? (
          <p className="muted">Choose a section to see its content history.</p>
        ) : contentLoading ? (
          <div className="loading-panel" aria-busy="true">
            Loading section history…
          </div>
        ) : contentError !== null ? (
          <div className="banner banner-error" role="alert">
            {contentError}
          </div>
        ) : contentVersions.length === 0 ? (
          <p className="muted">This section has no recorded versions yet.</p>
        ) : (
          <>
            <ul className="history-list">
              {contentVersions.map((version) => (
                <li key={version.id}>
                  <button
                    type="button"
                    className="history-version"
                    aria-pressed={contentPreview?.version.id === version.id}
                    onClick={() => void previewContent(version)}
                  >
                    <span>Version {version.id}</span>
                    <span className="muted">
                      {versionLabel(version.actor, version.summary)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {contentPreviewError !== null ? (
              <div className="banner banner-error" role="alert">
                {contentPreviewError}
              </div>
            ) : null}
            {contentPreview !== null ? (
              <div className="history-preview" aria-label="Section version preview">
                <p className="muted">
                  {versionLabel(
                    contentPreview.version.actor,
                    contentPreview.version.summary,
                  )}
                </p>
                <pre>{contentPreview.version.markdown || 'This version is empty.'}</pre>
                {canRestoreContent ? (
                  <button
                    type="button"
                    className="button button-danger"
                    disabled={restoringContent}
                    onClick={() => void restoreContent(contentPreview.version)}
                  >
                    {restoringContent
                      ? 'Restoring…'
                      : `Restore version ${contentPreview.version.id}`}
                  </button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </section>

      <section className="history-column" aria-label="Tree history">
        <h2>Tree history</h2>
        {!isTreeOwner ? (
          <p className="muted">Tree structure history is available to the tree owner.</p>
        ) : treeLoading && treeVersions.length === 0 ? (
          <div className="loading-panel" aria-busy="true">
            Loading tree history…
          </div>
        ) : treeError !== null ? (
          <div className="banner banner-error" role="alert">
            {treeError}
          </div>
        ) : treeVersions.length === 0 ? (
          <p className="muted">This tree has no recorded versions yet.</p>
        ) : (
          <>
            <ul className="history-list">
              {treeVersions.map((version) => (
                <li key={version.treeVersion}>
                  <button
                    type="button"
                    className="history-version"
                    aria-pressed={treePreview?.treeVersion === version.treeVersion}
                    onClick={() => void previewTree(version)}
                  >
                    <span>Tree version {version.treeVersion}</span>
                    <span className="muted">
                      {versionLabel(version.actor, version.summary)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {treeNextBefore !== null ? (
              <button
                type="button"
                className="button button-small"
                disabled={treeLoading}
                onClick={() => void loadTreePage(treeNextBefore)}
              >
                {treeLoading ? 'Loading…' : 'Load older versions'}
              </button>
            ) : null}
            {treePreviewError !== null ? (
              <div className="banner banner-error" role="alert">
                {treePreviewError}
              </div>
            ) : null}
            {treePreview !== null ? (
              <div className="history-preview" aria-label="Tree version preview">
                <p className="muted">
                  {treePreview.snapshot.nodes.length} sections ·{' '}
                  {treePreview.source}
                </p>
                <p>{diffSummary(treePreview)}</p>
                <button
                  type="button"
                  className="button button-danger"
                  disabled={restoringTree}
                  onClick={() => void restoreTree(treePreview)}
                >
                  {restoringTree
                    ? 'Restoring…'
                    : `Restore tree version ${treePreview.treeVersion}`}
                </button>
              </div>
            ) : null}
          </>
        )}
      </section>
    </section>
  );
}
