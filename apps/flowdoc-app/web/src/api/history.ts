/**
 * History and restore clients for the tree-only SPA.
 *
 * Section content history is the ordinary document-version API, addressed by
 * the section's `contentDocumentId`. Tree structure history is the owner-only
 * tree history API, addressed by the tree container id. Restore writes are
 * cookie-authenticated and go through the BFF like every other SPA request.
 */

import { ApiError, apiRequest, requireBody } from './client';

export type HistoryActor = {
  id: string;
  name: string;
  color?: string;
};

export type ContentHistoryVersion = {
  id: number;
  documentId: string;
  actor: HistoryActor | null;
  actors: HistoryActor[];
  summary: string;
  createdAt: string;
};

export type ContentVersionDetail = {
  version: ContentHistoryVersion & { markdown: string };
};

export type TreeHistorySource = 'mutation' | 'restore' | 'instantiate';
export type TreeHistoryEventType = string | null;

export type TreeHistoryVersion = {
  treeVersion: number;
  source: TreeHistorySource;
  actor: HistoryActor | null;
  createdAt: string;
  summary: string;
  eventType: TreeHistoryEventType;
  nodeId: string | null;
  contentStatus?: 'erased';
};

export type TreeHistoryPage = {
  versions: TreeHistoryVersion[];
  nextBeforeVersion: number | null;
};

export type TreeDiff = {
  added: string[];
  removed: string[];
  moved: string[];
  renamed: string[];
  contentChanged: string[];
  templateChanged: boolean;
  policyChanged: string[];
  capabilitiesChanged: string[];
};

export type TreeVersionDetail = {
  treeVersion: number;
  source: TreeHistorySource;
  actor: HistoryActor | null;
  createdAt: string;
  snapshot: {
    documentId: string;
    treeVersion: number;
    rootId: string | null;
    nodes: Array<{ id: string; label: string; parentId: string | null }>;
  };
  diff: TreeDiff;
};

export type RestoreTreeResult = {
  treeVersion: number;
  restoredFrom: number;
  noop: boolean;
};

function historyPath(documentId: string): string {
  return `/api/documents/${encodeURIComponent(documentId)}/history`;
}

export async function listContentHistory(
  documentId: string,
  limit = 50,
): Promise<ContentHistoryVersion[]> {
  const result = await apiRequest<{ versions: ContentHistoryVersion[] }>(
    `${historyPath(documentId)}?limit=${encodeURIComponent(String(limit))}`,
  );
  return requireBody(result).versions;
}

export async function getContentVersion(
  documentId: string,
  versionId: number,
): Promise<ContentVersionDetail> {
  const result = await apiRequest<ContentVersionDetail>(
    `${historyPath(documentId)}/${encodeURIComponent(String(versionId))}`,
  );
  return requireBody(result);
}

export async function restoreContentVersion(
  documentId: string,
  versionId: number,
): Promise<void> {
  await apiRequest(
    `${historyPath(documentId)}/${encodeURIComponent(String(versionId))}/restore`,
    { method: 'POST' },
  );
}

function treeHistoryPath(documentId: string): string {
  return `/api/documents/${encodeURIComponent(documentId)}/tree/history`;
}

export async function listTreeHistory(
  documentId: string,
  options: { limit?: number; beforeVersion?: number } = {},
): Promise<TreeHistoryPage> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set('limit', String(options.limit));
  if (options.beforeVersion !== undefined) {
    query.set('beforeVersion', String(options.beforeVersion));
  }
  const suffix = query.size === 0 ? '' : `?${query.toString()}`;
  const result = await apiRequest<TreeHistoryPage>(
    `${treeHistoryPath(documentId)}${suffix}`,
  );
  return requireBody(result);
}

export async function getTreeVersion(
  documentId: string,
  version: number,
): Promise<TreeVersionDetail> {
  const result = await apiRequest<TreeVersionDetail>(
    `/api/documents/${encodeURIComponent(documentId)}/tree/versions/${encodeURIComponent(String(version))}`,
  );
  return requireBody(result);
}

export async function restoreTreeVersion(
  documentId: string,
  version: number,
  baseVersion: number,
): Promise<RestoreTreeResult> {
  const result = await apiRequest<RestoreTreeResult>(
    `/api/documents/${encodeURIComponent(documentId)}/tree/restore`,
    {
      method: 'POST',
      headers: { 'If-Match': `"tree-${baseVersion}"` },
      body: JSON.stringify({ version }),
    },
  );
  return requireBody(result);
}

/** A caller-facing message for history and restore failures. */
export function describeHistoryError(error: unknown): string {
  if (error instanceof ApiError) {
    const status = error.status;
    if (status === 0) {
      return 'The server could not be reached. Check your connection and try again.';
    }
    if (status === 401) {
      return 'Your session has expired. Sign in again, then retry.';
    }
    if (status === 403) {
      return 'You do not have permission to view or restore this history.';
    }
    if (status === 404) {
      return 'That history version is no longer available.';
    }
    if (status === 409) {
      return 'The tree changed since this history was loaded. Refresh and try again.';
    }
    if (status === 428) {
      return 'The tree version is required before restoring. Refresh and try again.';
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}
