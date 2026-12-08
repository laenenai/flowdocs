/**
 * Client for the Go BFF. Every request is same-origin and cookie-carrying;
 * the BFF owns all bearer tokens, so this client never sets an
 * Authorization header (and drops one if a caller tries).
 */

import { templateCreateBody } from './templates';
import type { AssetSummary, AssetVariantName } from 'flowdoc';
import type {
  DocumentRole,
  RequirementsProjection,
  ReviewStatusEvent,
  TemplateCreateInput,
  TemplateDetail,
  TemplateSummary,
} from './types';

// Page components import the protocol types from this module.
export type { DocumentRole, ReviewStatusEvent } from './types';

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

/**
 * Pulls the server's own message out of an error body when it has one, so a
 * 422/409 detail like `{error: 'locale must be a language tag'}` surfaces in
 * `error.message` instead of the generic status sentence.
 */
function serverMessage(body: unknown): string | null {
  if (typeof body === 'object' && body !== null) {
    const message = (body as { error?: unknown }).error;
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
  }
  return null;
}

/** The only error shape callers need to handle. status 0 = no HTTP answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    super(
      message ??
        serverMessage(body) ??
        `API request failed with status ${status}`,
    );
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

// Templates

export async function listTemplates(
  bucket?: string,
): Promise<TemplateSummary[]> {
  const query =
    bucket === undefined || bucket === ''
      ? ''
      : `?bucket=${encodeURIComponent(bucket)}`;
  const payload = await apiRequest<{ templates: TemplateSummary[] }>(
    `/api/templates${query}`,
  );
  return requireBody(payload).templates;
}

export async function getTemplate(
  id: string,
  version: string,
): Promise<TemplateDetail> {
  const detail = await apiRequest<TemplateDetail>(
    `/api/templates/${encodeURIComponent(id)}/versions/${encodeURIComponent(
      version,
    )}`,
  );
  return requireBody(detail);
}

/**
 * Creates a document in the selected bucket from a pinned template version.
 * The canonical route embeds the bucket; the body carries the template fields.
 */
export async function createDocumentFromTemplate(
  input: TemplateCreateInput,
): Promise<DocumentSummary> {
  const document = await apiRequest<DocumentSummary>(
    `/api/buckets/${encodeURIComponent(input.bucket)}/documents`,
    {
      method: 'POST',
      body: JSON.stringify(templateCreateBody(input)),
    },
  );
  return requireBody(document);
}

// Requirements and review lifecycle

/** The checklist and the actions the current actor may take on it. */
export async function getRequirements(
  id: string,
): Promise<RequirementsProjection> {
  const projection = await apiRequest<RequirementsProjection>(
    `/api/documents/${encodeURIComponent(id)}/requirements`,
  );
  return requireBody(projection);
}

/** The role the caller's cookie grants; pages gate owner-only surfaces on it. */
export async function getDocumentAccess(
  id: string,
): Promise<{ role: DocumentRole }> {
  const access = await apiRequest<{ role: DocumentRole }>(
    `/api/documents/${encodeURIComponent(id)}/access`,
  );
  return requireBody(access);
}

function reasonField(reason: string | undefined): { reason?: string } {
  const trimmed = reason?.trim() ?? '';
  return trimmed === '' ? {} : { reason: trimmed };
}

export async function submitDocument(
  id: string,
  expectedManifestDigest: string,
): Promise<ReviewStatusEvent> {
  const event = await apiRequest<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({ expectedManifestDigest }),
    },
  );
  return requireBody(event);
}

export async function acceptDocument(
  id: string,
  expectedManifestDigest: string,
  reason?: string,
): Promise<ReviewStatusEvent> {
  const event = await apiRequest<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/accept`,
    {
      method: 'POST',
      body: JSON.stringify({
        expectedManifestDigest,
        ...reasonField(reason),
      }),
    },
  );
  return requireBody(event);
}

export async function returnDocument(
  id: string,
  expectedManifestDigest: string,
  reason: string,
): Promise<ReviewStatusEvent> {
  const event = await apiRequest<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/return`,
    {
      method: 'POST',
      body: JSON.stringify({
        expectedManifestDigest,
        ...reasonField(reason),
      }),
    },
  );
  return requireBody(event);
}

/** The server requires a reason even though the route marks it optional. */
export async function reopenDocument(
  id: string,
  reason: string,
): Promise<ReviewStatusEvent> {
  const event = await apiRequest<ReviewStatusEvent>(
    `/api/documents/${encodeURIComponent(id)}/reopen`,
    {
      method: 'POST',
      body: JSON.stringify(reasonField(reason)),
    },
  );
  return requireBody(event);
}

// Assets

/** Reads a non-JSON asset failure without losing the server's status. */
async function assetErrorFromResponse(response: Response): Promise<ApiError> {
  const text = await response.text();
  let body: unknown = undefined;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return new ApiError(response.status, body);
}

/**
 * Uploads the image bytes to the document's encrypted-asset endpoint. The raw
 * file is the request body with its own image content type; the BFF proxy
 * supplies the bearer token, so this stays cookie-only.
 */
export async function uploadDocumentAsset(
  documentId: string,
  file: File,
): Promise<AssetSummary> {
  const path = `/api/documents/${encodeURIComponent(documentId)}/assets`;
  let response: Response;
  try {
    response = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
      },
      body: file,
    });
  } catch (error) {
    throw new ApiError(
      0,
      undefined,
      `network request to ${path} failed: ${String(error)}`,
    );
  }

  if (!response.ok) {
    throw await assetErrorFromResponse(response);
  }

  const text = await response.text();
  let body: unknown = undefined;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      throw new ApiError(
        response.status,
        text,
        'The server returned an invalid asset response.',
      );
    }
  }
  if (
    body === null ||
    typeof body !== 'object' ||
    !('asset' in body) ||
    typeof (body as { asset?: unknown }).asset !== 'object' ||
    (body as { asset?: unknown }).asset === null
  ) {
    throw new ApiError(
      response.status,
      body,
      'The server did not return the uploaded asset.',
    );
  }
  return (body as { asset: AssetSummary }).asset;
}

/** Downloads one decrypted rendition as a blob for the editor to object-URL. */
export async function fetchDocumentAsset(
  documentId: string,
  assetId: string,
  variant: AssetVariantName,
  signal?: AbortSignal,
): Promise<Blob> {
  const path = `/api/documents/${encodeURIComponent(
    documentId,
  )}/assets/${encodeURIComponent(assetId)}?variant=${encodeURIComponent(
    variant,
  )}`;
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: 'same-origin',
      signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    throw new ApiError(
      0,
      undefined,
      `network request to ${path} failed: ${String(error)}`,
    );
  }

  if (!response.ok) {
    throw await assetErrorFromResponse(response);
  }
  return response.blob();
}
