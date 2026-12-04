/**
 * Typed client for the sandbox HTTP API. See docs/API.md.
 *
 * Set VITE_API_URL to a server origin (for example http://localhost:3000) to
 * call the API directly. When it is unset, requests use the relative `/api`
 * paths handled by the Vite dev proxy.
 */

export type DocumentSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type BlockSummary = {
  id: string;
  index: number;
  type: string;
  text: string;
};

export type Actor = {
  id?: string;
  name: string;
  color?: string;
};

export type HistoryVersionSummary = {
  id: number;
  documentId: string;
  actor: Actor;
  actors: Actor[];
  summary: string;
  createdAt: string;
};

export type HistoryVersionDetail = HistoryVersionSummary & {
  markdown: string;
};

export type AuthMode = 'dev' | 'jwt';

export type AuthConfig = { mode: AuthMode };

export type DocumentRole = 'viewer' | 'commenter' | 'editor' | 'owner';

export type DevTokenResponse = { token: string };

export type HealthResponse = { ok: true };

export type MarkdownResponse = { markdown: string };

export type BlockMarkdownResponse = { blockId: string; markdown: string };

export type UpdateBlockMarkdownResponse = { blockId: string };

export type CreateBlocksResponse = { inserted: number; blockIds: string[] };

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

const configuredApiUrl = import.meta.env.VITE_API_URL?.trim();
const apiBase = configuredApiUrl ? configuredApiUrl.replace(/\/+$/, '') : '';

let apiAccessToken: string | null = null;

/**
 * Sets the bearer token used by every subsequent API request in this tab.
 * Document pages set a document-scoped dev/production token while mounted.
 */
export function setApiAccessToken(token: string | null): void {
  apiAccessToken = token;
}

function apiUrl(path: string): string {
  if (!apiBase) {
    return path;
  }

  // Accept either an origin (http://localhost:3000) or an origin + /api.
  if (apiBase.endsWith('/api') && path.startsWith('/api/')) {
    return `${apiBase}${path.slice('/api'.length)}`;
  }

  return `${apiBase}${path}`;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (apiAccessToken !== null && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${apiAccessToken}`);
  }
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(path), { ...init, headers });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : 'Unknown network error';
    throw new ApiError(0, `Could not reach the API: ${detail}`, cause);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let body: unknown;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!response.ok) {
    const message =
      body !== null &&
      typeof body === 'object' &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : `Request failed with status ${response.status}`;

    throw new ApiError(response.status, message, body);
  }

  return body as T;
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return 'Something went wrong.';
}

// Health

export function getHealth(): Promise<HealthResponse> {
  return request<HealthResponse>('/api/health');
}

// Auth (dev sandbox)

export function getAuthConfig(): Promise<AuthConfig> {
  return request<AuthConfig>('/api/auth/config');
}

export function createDevToken(
  documentId: string,
  role: DocumentRole = 'owner',
  name?: string,
): Promise<DevTokenResponse> {
  return request<DevTokenResponse>('/api/dev/token', {
    method: 'POST',
    body: JSON.stringify({documentId, role, name}),
  });
}

// Documents

export async function listDocuments(): Promise<DocumentSummary[]> {
  const result = await request<{ documents: DocumentSummary[] }>('/api/documents');
  return result.documents;
}

export function createDocument(title?: string): Promise<DocumentSummary> {
  return request<DocumentSummary>('/api/documents', {
    method: 'POST',
    body: JSON.stringify(title === undefined ? {} : { title }),
  });
}

export function getDocument(id: string): Promise<DocumentSummary> {
  return request<DocumentSummary>(`/api/documents/${encodeURIComponent(id)}`);
}

export function renameDocument(id: string, title: string): Promise<DocumentSummary> {
  return request<DocumentSummary>(`/api/documents/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
}

export function deleteDocument(id: string): Promise<void> {
  return request<void>(`/api/documents/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export async function getDocumentMarkdown(id: string): Promise<string> {
  const result = await request<MarkdownResponse>(
    `/api/documents/${encodeURIComponent(id)}/markdown`,
  );
  return result.markdown;
}

export function updateDocumentMarkdown(
  id: string,
  markdown: string,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(`/api/documents/${encodeURIComponent(id)}/markdown`, {
    method: 'PUT',
    body: JSON.stringify({ markdown }),
  });
}

// History

export async function listDocumentHistory(
  id: string,
  limit = 100,
): Promise<HistoryVersionSummary[]> {
  const result = await request<{ versions: HistoryVersionSummary[] }>(
    `/api/documents/${encodeURIComponent(id)}/history?limit=${limit}`,
  );
  return result.versions;
}

export async function getHistoryVersion(
  id: string,
  versionId: number,
): Promise<HistoryVersionDetail> {
  const result = await request<{ version: HistoryVersionDetail }>(
    `/api/documents/${encodeURIComponent(id)}/history/${versionId}`,
  );
  return result.version;
}

export function restoreHistoryVersion(
  id: string,
  versionId: number,
): Promise<{ ok: true }> {
  return request<{ ok: true }>(
    `/api/documents/${encodeURIComponent(id)}/history/${versionId}/restore`,
    {
      method: 'POST',
    },
  );
}

// Blocks

export async function listBlocks(documentId: string): Promise<BlockSummary[]> {
  const result = await request<{ blocks: BlockSummary[] }>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks`,
  );
  return result.blocks;
}

export async function getBlock(documentId: string, blockId: string): Promise<BlockSummary> {
  const result = await request<{ block: BlockSummary }>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`,
  );
  return result.block;
}

export async function getBlockMarkdown(
  documentId: string,
  blockId: string,
): Promise<BlockMarkdownResponse> {
  return request<BlockMarkdownResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(
      blockId,
    )}/markdown`,
  );
}

export function updateBlockMarkdown(
  documentId: string,
  blockId: string,
  markdown: string,
): Promise<UpdateBlockMarkdownResponse> {
  return request<UpdateBlockMarkdownResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(
      blockId,
    )}/markdown`,
    {
      method: 'PUT',
      body: JSON.stringify({ markdown }),
    },
  );
}

export function createBlocks(
  documentId: string,
  markdown: string,
  afterBlockId?: string,
): Promise<CreateBlocksResponse> {
  return request<CreateBlocksResponse>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks`,
    {
      method: 'POST',
      body: JSON.stringify(
        afterBlockId === undefined ? { markdown } : { markdown, afterBlockId },
      ),
    },
  );
}

export function deleteBlock(documentId: string, blockId: string): Promise<void> {
  return request<void>(
    `/api/documents/${encodeURIComponent(documentId)}/blocks/${encodeURIComponent(blockId)}`,
    { method: 'DELETE' },
  );
}
