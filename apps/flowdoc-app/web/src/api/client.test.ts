import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  createDocument,
  getAppConfig,
  getDocument,
  listDocuments,
  type DocumentSummary,
} from './client';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const summary: DocumentSummary = {
  id: 'd1',
  bucket: 'acme',
  key: 'contracts/msa',
  address: 'acme/contracts/msa',
  title: 'Master agreement',
  createdAt: '2026-12-08T09:00:00Z',
  updatedAt: '2026-12-08T10:00:00Z',
};

/** Runs `call` and returns the thrown value, or null when it resolves. */
async function rejectionOf(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => null,
    (error: unknown) => error,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiRequest', () => {
  it('returns the decoded JSON body of a 200 response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ hello: 'world' }));

    await expect(apiRequest<{ hello: string }>('/api/thing')).resolves.toEqual({
      hello: 'world',
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/thing',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('sends no Content-Type when the request has no body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await apiRequest('/api/thing');

    const init = fetchMock.mock.calls[0][1];
    expect(init.credentials).toBe('same-origin');
    expect(init.headers.get('content-type')).toBeNull();
  });

  it('sets Content-Type only when a body is present, and never Authorization', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 201));

    await apiRequest('/api/thing', { method: 'POST', body: JSON.stringify({ a: 1 }) });

    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.get('content-type')).toBe('application/json');
    expect(init.headers.get('authorization')).toBeNull();
  });

  it('drops any Authorization header a caller tries to pass', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}));

    await apiRequest('/api/thing', {
      headers: { Authorization: 'Bearer nope' },
    });

    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.get('authorization')).toBeNull();
  });

  it('returns undefined for a 204 response', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(apiRequest('/api/thing', { method: 'POST' })).resolves.toBeUndefined();
  });

  it('returns undefined when a 2xx response has an empty body', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(apiRequest('/api/thing')).resolves.toBeUndefined();
  });

  it('throws ApiError with the status and parsed body for a non-2xx response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'not found' }, 404));

    const error = await rejectionOf(() => apiRequest('/api/thing'));

    if (!(error instanceof ApiError)) {
      throw new Error(`expected an ApiError, got ${String(error)}`);
    }
    expect(error.status).toBe(404);
    expect(error.body).toEqual({ error: 'not found' });
  });

  it('throws ApiError with status 0 when the network request fails', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));

    const error = await rejectionOf(() => apiRequest('/api/thing'));

    if (!(error instanceof ApiError)) {
      throw new Error(`expected an ApiError, got ${String(error)}`);
    }
    expect(error.status).toBe(0);
    expect(error.message).toContain('fetch failed');
  });
});

describe('documents API', () => {
  it('listDocuments unwraps the documents key', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ documents: [summary] }));

    await expect(listDocuments()).resolves.toEqual([summary]);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/documents');
  });

  it('listDocuments answers an empty list when the payload has no documents', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ documents: [] }));

    await expect(listDocuments()).resolves.toEqual([]);
  });

  it('createDocument POSTs a JSON document and returns the summary', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(summary, 201));

    await expect(createDocument('Master agreement')).resolves.toEqual(summary);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents');
    expect(init.method).toBe('POST');
    expect(init.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({ title: 'Master agreement' });
  });

  it('getDocument fetches a single document by id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(summary));

    await expect(getDocument('d1')).resolves.toEqual(summary);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/documents/d1');
  });

  it('getDocument URL-encodes the document id', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(summary));

    await getDocument('doc 1');

    expect(fetchMock.mock.calls[0][0]).toBe('/api/documents/doc%201');
  });
});

describe('app config', () => {
  it('getAppConfig reads the boot configuration from the BFF', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ collabUrl: 'wss://collab.example.test/yjs', bucket: 'acme' }),
    );

    await expect(getAppConfig()).resolves.toEqual({
      collabUrl: 'wss://collab.example.test/yjs',
      bucket: 'acme',
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/bff/config');
  });
});
