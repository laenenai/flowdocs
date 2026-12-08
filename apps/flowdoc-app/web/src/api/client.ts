/**
 * Client for the Go BFF. Every request is same-origin and cookie-carrying;
 * the BFF owns all bearer tokens, so this client never sets an
 * Authorization header (and drops one if a caller tries).
 */

/** A document as the Node API summarizes it (packages/server DocumentSummary). */
export type DocumentSummary = {
  id: string;
  bucket: string;
  key: string;
  address: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

/** The boot configuration the BFF hands the SPA (GET /bff/config). */
export type AppConfig = {
  collabUrl: string;
  bucket: string;
};

/** The only error shape callers need to handle. status 0 = no HTTP answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `API request failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T | undefined> {
  const headers = new Headers(init.headers);
  if (init.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  // The BFF attaches its own Authorization when it proxies to the API.
  headers.delete('Authorization');

  let response: Response;
  try {
    response = await fetch(path, { ...init, credentials: 'same-origin', headers });
  } catch (error) {
    throw new ApiError(
      0,
      undefined,
      `network request to ${path} failed: ${String(error)}`,
    );
  }

  const text = await response.text();

  if (!response.ok) {
    let body: unknown = undefined;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    throw new ApiError(response.status, body);
  }

  if (response.status === 204 || response.status === 205 || text.length === 0) {
    return undefined;
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new ApiError(
      response.status,
      text,
      `invalid JSON in response from ${path}: ${String(error)}`,
    );
  }
}

/** Unwraps a required JSON body: 2xx with no body is a broken contract. */
export function requireBody<T>(body: T | undefined): T {
  if (body === undefined) {
    throw new ApiError(0, undefined, 'expected a JSON body in the response');
  }
  return body;
}

export async function listDocuments(): Promise<DocumentSummary[]> {
  const payload = await apiRequest<{ documents?: DocumentSummary[] }>(
    '/api/documents',
  );
  return payload?.documents ?? [];
}

export async function createDocument(title: string): Promise<DocumentSummary> {
  const document = await apiRequest<DocumentSummary>('/api/documents', {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  return requireBody(document);
}

export async function getDocument(id: string): Promise<DocumentSummary> {
  const document = await apiRequest<DocumentSummary>(
    `/api/documents/${encodeURIComponent(id)}`,
  );
  return requireBody(document);
}

export async function getAppConfig(): Promise<AppConfig> {
  const config = await apiRequest<AppConfig>('/bff/config');
  return requireBody(config);
}
