import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  fetchDocumentAsset,
  getAppConfig,
  requireBody,
  uploadDocumentAsset,
} from './client';
import type { AssetSummary } from 'flowdoc';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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

describe('requireBody', () => {
  it('returns a present body unchanged', () => {
    expect(requireBody({ ok: true })).toEqual({ ok: true });
  });

  it('rejects a missing body as a broken contract', () => {
    expect(() => requireBody(undefined)).toThrow(ApiError);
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
      pdfEnabled: false,
    });
    expect(fetchMock.mock.calls[0][0]).toBe('/bff/config');
  });

  it('getAppConfig parses the PDF opt-in and treats a missing field as false', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ collabUrl: 'ws://collab', bucket: 'acme', pdfEnabled: true }),
    );
    await expect(getAppConfig()).resolves.toMatchObject({ pdfEnabled: true });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ collabUrl: 'ws://collab', bucket: 'acme' }),
    );
    await expect(getAppConfig()).resolves.toMatchObject({ pdfEnabled: false });
  });
});

describe('ApiError messages', () => {
  it('derives the message from the server {error} detail on a failed request', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'locale must be a language tag' }, 422),
    );

    const error = await rejectionOf(() => apiRequest('/api/thing'));

    if (!(error instanceof ApiError)) {
      throw new Error(`expected an ApiError, got ${String(error)}`);
    }
    expect(error.status).toBe(422);
    expect(error.message).toBe('locale must be a language tag');
  });

  it('keeps the synthetic default when the body carries no usable detail', () => {
    expect(new ApiError(502, { note: 'unrelated' }).message).toBe(
      'API request failed with status 502',
    );
    expect(new ApiError(500, 'plain text body').message).toBe(
      'API request failed with status 500',
    );
    expect(new ApiError(422, { error: '' }).message).toBe(
      'API request failed with status 422',
    );
  });

  it('still prefers an explicit message argument over the server detail', () => {
    const error = new ApiError(
      0,
      { error: 'session expired' },
      'network request failed',
    );

    expect(error.message).toBe('network request failed');
  });
});

describe('assets API', () => {
  const asset: AssetSummary = {
    id: 'a1',
    documentId: 'd1',
    mimeType: 'image/png',
    byteSize: 6,
    width: 1,
    height: 1,
    sha256: 'c'.repeat(64),
  };

  it('uploads the raw file with its own content type and unwraps the asset', async () => {
    const file = new File(['pixels'], 'photo.png', { type: 'image/png' });
    fetchMock.mockResolvedValueOnce(jsonResponse({ asset }, 201));

    await expect(uploadDocumentAsset('d1', file)).resolves.toEqual(asset);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents/d1/assets');
    expect(init.method).toBe('POST');
    expect(init.body).toBe(file);
    expect(init.credentials).toBe('same-origin');
    const headers = new Headers(init.headers);
    expect(headers.get('content-type')).toBe('image/png');
    expect(headers.get('authorization')).toBeNull();
  });

  it('falls back to application/octet-stream when the file has no type', async () => {
    const file = new File(['bytes'], 'unknown.bin');
    fetchMock.mockResolvedValueOnce(jsonResponse({ asset }, 201));

    await uploadDocumentAsset('d1', file);

    const headers = new Headers(fetchMock.mock.calls[0][1].headers);
    expect(headers.get('content-type')).toBe('application/octet-stream');
  });

  it('URL-encodes the document id in the upload path', async () => {
    const file = new File(['pixels'], 'photo.png', { type: 'image/png' });
    fetchMock.mockResolvedValueOnce(jsonResponse({ asset }, 201));

    await uploadDocumentAsset('doc 1/2', file);

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/documents/doc%201%2F2/assets',
    );
  });

  it('rejects a failed upload with an ApiError carrying the server status and message', async () => {
    const file = new File(['pixels'], 'photo.png', { type: 'image/png' });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'image is too large' }, 413),
    );

    const error = await rejectionOf(() => uploadDocumentAsset('d1', file));

    if (!(error instanceof ApiError)) {
      throw new Error(`expected an ApiError, got ${String(error)}`);
    }
    expect(error.status).toBe(413);
    expect(error.message).toBe('image is too large');
  });

  it('rejects a 2xx upload response that carries no asset object', async () => {
    const file = new File(['pixels'], 'photo.png', { type: 'image/png' });
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true }, 201));

    const error = await rejectionOf(() => uploadDocumentAsset('d1', file));

    if (!(error instanceof ApiError)) {
      throw new Error(`expected an ApiError, got ${String(error)}`);
    }
    expect(error.status).toBe(201);
  });

  it('fetches one rendition as a blob with the variant query and same-origin credentials', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );

    const blob = await fetchDocumentAsset('d1', 'a1', 'thumb');

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/documents/d1/assets/a1?variant=thumb',
    );
    const init = fetchMock.mock.calls[0][1];
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.credentials).toBe('same-origin');
    expect(new Headers(init.headers).get('authorization')).toBeNull();
    expect(blob).toBeInstanceOf(Blob);
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([
      1, 2, 3,
    ]);
  });

  it('URL-encodes both ids in the fetch path', async () => {
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array([0])));

    await fetchDocumentAsset('doc 1', 'a/1', 'full');

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/documents/doc%201/assets/a%2F1?variant=full',
    );
  });

  it('rejects a failed fetch with an ApiError carrying the server status', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'asset missing' }, 404),
    );

    const error = await rejectionOf(() =>
      fetchDocumentAsset('d1', 'a1', 'medium'),
    );

    if (!(error instanceof ApiError)) {
      throw new Error(`expected an ApiError, got ${String(error)}`);
    }
    expect(error.status).toBe(404);
    expect(error.message).toBe('asset missing');
  });

  it('rethrows an AbortError instead of wrapping it', async () => {
    const abort = new DOMException('aborted', 'AbortError');
    fetchMock.mockRejectedValueOnce(abort);

    const error = await rejectionOf(() =>
      fetchDocumentAsset('d1', 'a1', 'thumb', new AbortController().signal),
    );

    expect(error).toBe(abort);
  });
});
