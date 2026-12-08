import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  acceptDocument,
  apiRequest,
  createDocument,
  createDocumentFromTemplate,
  fetchDocumentAsset,
  getAppConfig,
  getDocument,
  getDocumentAccess,
  getRequirements,
  getTemplate,
  listDocuments,
  listTemplates,
  reopenDocument,
  returnDocument,
  submitDocument,
  uploadDocumentAsset,
  type DocumentSummary,
} from './client';
import type {
  RequirementsProjection,
  ReviewStatusEvent,
  TemplateCreateInput,
  TemplateDetail,
  TemplateSummary,
} from './types';
import type { AssetSummary } from 'flowdoc';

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

const templateSummary: TemplateSummary = {
  id: 'vendor-policy',
  version: '1.0.0',
  scope: 'bucket',
  label: { en: 'Vendor policy' },
  requiredCount: 2,
  optionalCount: 1,
};

const templateDetail: TemplateDetail = {
  templateId: 'vendor-policy',
  version: '1.0.0',
  scope: 'bucket',
  label: { en: 'Vendor policy' },
  manifest: {
    schema: 1,
    id: 'vendor-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: { en: 'Vendor policy' },
    blocks: [],
    checks: [],
  },
};

const createInput: TemplateCreateInput = {
  bucket: 'demo-bucket',
  title: 'Vendor policy',
  templateId: 'vendor-policy',
  templateVersion: '1.0.0',
};

const projection: RequirementsProjection = {
  status: 'ready',
  manifestDigest: 'a'.repeat(64),
  template: {
    id: 'vendor-policy',
    version: '1.0.0',
    label: { en: 'Vendor policy' },
  },
  summary: {
    requiredTotal: 1,
    requiredMet: 1,
    requiredApproved: 0,
    blockingComments: 0,
    submissionMet: true,
  },
  blocks: [],
  checks: [],
  comments: [],
  sections: [],
  workflow: null,
  digestVersion: 1,
  reasons: [],
  latestSignoff: null,
  latestStatusEvent: null,
  allowedActions: ['submit'],
  canManageBlockingComments: false,
};

const statusEvent: ReviewStatusEvent = {
  id: 'event-1',
  documentId: 'd1',
  event: 'submit',
  actorId: 'actor-1',
  actorName: 'Priya',
  reason: null,
  manifestDigest: 'a'.repeat(64),
  createdAt: '2026-12-08T10:00:00Z',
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

describe('templates API', () => {
  it('listTemplates GETs /api/templates and unwraps the summaries', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ templates: [templateSummary] }),
    );

    await expect(listTemplates()).resolves.toEqual([templateSummary]);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/templates');
    expect(init.method ?? 'GET').toBe('GET');
  });

  it('listTemplates scopes the gallery request to the selected bucket', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ templates: [templateSummary] }),
    );

    await listTemplates('acme');

    expect(fetchMock.mock.calls[0][0]).toBe('/api/templates?bucket=acme');
  });

  it('getTemplate GETs the pinned version URL and returns the detail', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(templateDetail));

    await expect(getTemplate('vendor-policy', '1.0.0')).resolves.toEqual(
      templateDetail,
    );

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/templates/vendor-policy/versions/1.0.0',
    );
  });

  it('getTemplate encodes ids and versions in the path', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(templateDetail));

    await getTemplate('vendor-policy/annex', '1.0.0 beta');

    expect(fetchMock.mock.calls[0][0]).toBe(
      '/api/templates/vendor-policy%2Fannex/versions/1.0.0%20beta',
    );
  });

  it('createDocumentFromTemplate POSTs the trimmed body to the bucket documents route', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(summary, 201));

    const created = await createDocumentFromTemplate({
      ...createInput,
      title: '  Vendor policy  ',
      key: ' legal/vendor-policy ',
      locale: 'ar',
    });

    expect(created).toEqual(summary);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/buckets/demo-bucket/documents');
    expect(init.method).toBe('POST');
    expect(init.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({
      title: 'Vendor policy',
      key: 'legal/vendor-policy',
      templateId: 'vendor-policy',
      templateVersion: '1.0.0',
      locale: 'ar',
    });
  });

  it('createDocumentFromTemplate omits blank optional fields but always pins the version', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(summary, 201));

    await createDocumentFromTemplate({
      ...createInput,
      key: '   ',
      locale: '',
    });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      title: 'Vendor policy',
      templateId: 'vendor-policy',
      templateVersion: '1.0.0',
    });
  });
});

describe('requirements API', () => {
  it('getRequirements GETs the exact requirements URL', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(projection));

    await expect(getRequirements('d1')).resolves.toEqual(projection);

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents/d1/requirements');
    expect(init.method ?? 'GET').toBe('GET');
  });

  it('getDocumentAccess GETs the access URL and returns the role', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ role: 'editor' }));

    await expect(getDocumentAccess('d1')).resolves.toEqual({ role: 'editor' });

    expect(fetchMock.mock.calls[0][0]).toBe('/api/documents/d1/access');
  });
});

describe('review lifecycle API', () => {
  it('submitDocument POSTs the expected manifest digest only', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusEvent));

    await expect(submitDocument('d1', 'manifest-1')).resolves.toEqual(
      statusEvent,
    );

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents/d1/submit');
    expect(init.method).toBe('POST');
    expect(init.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({
      expectedManifestDigest: 'manifest-1',
    });
  });

  it('acceptDocument POSTs the digest with an optional reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusEvent));

    await acceptDocument('d1', 'manifest-1', '  Looks good.  ');

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents/d1/accept');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      expectedManifestDigest: 'manifest-1',
      reason: 'Looks good.',
    });
  });

  it('acceptDocument omits a blank accept reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusEvent));

    await acceptDocument('d1', 'manifest-1');

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      expectedManifestDigest: 'manifest-1',
    });
  });

  it('returnDocument POSTs the digest with the required reason', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusEvent));

    await returnDocument('d1', 'manifest-1', '  Fix section 2.  ');

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents/d1/return');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      expectedManifestDigest: 'manifest-1',
      reason: 'Fix section 2.',
    });
  });

  it('reopenDocument POSTs the reason and no digest', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusEvent));

    await reopenDocument('d1', '  New evidence arrived.  ');

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/api/documents/d1/reopen');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      reason: 'New evidence arrived.',
    });
  });

  it('surfaces every failure as an ApiError with the server status', async () => {
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['listTemplates', () => listTemplates()],
      ['getTemplate', () => getTemplate('vendor-policy', '1.0.0')],
      [
        'createDocumentFromTemplate',
        () => createDocumentFromTemplate(createInput),
      ],
      ['getRequirements', () => getRequirements('d1')],
      ['getDocumentAccess', () => getDocumentAccess('d1')],
      ['submitDocument', () => submitDocument('d1', 'manifest-1')],
      ['acceptDocument', () => acceptDocument('d1', 'manifest-1')],
      [
        'returnDocument',
        () => returnDocument('d1', 'manifest-1', 'Fix section 2.'),
      ],
      ['reopenDocument', () => reopenDocument('d1', 'New evidence arrived.')],
    ];

    for (const [name, call] of calls) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'denied' }, 404));
      const error = await rejectionOf(call);
      if (!(error instanceof ApiError)) {
        throw new Error(`${name} should reject with an ApiError`);
      }
      expect(error.status, name).toBe(404);
    }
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
