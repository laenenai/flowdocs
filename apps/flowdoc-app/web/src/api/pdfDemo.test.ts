import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AssetSummary } from 'flowdoc';
import {
  createPdfDocument,
  listDocumentAssets,
  listPdfDocuments,
} from './pdfDemo';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PDF showcase API', () => {
  it('creates a standalone PDF document through the same-origin BFF', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: 'pdf-1', title: 'Quarterly review' }, 201),
    );

    await expect(createPdfDocument('Quarterly review')).resolves.toEqual({
      id: 'pdf-1',
      title: 'Quarterly review',
    });

    const [path, init] = fetchMock.mock.calls[0];
    expect(path).toBe('/bff/pdf-documents');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(JSON.parse(String(init.body))).toEqual({ title: 'Quarterly review' });
    expect(new Headers(init.headers).get('authorization')).toBeNull();
  });

  it('lists the caller-visible standalone PDF documents', async () => {
    const documents = [
      { id: 'pdf-2', title: 'Contract', createdAt: '2026-12-09T12:00:00Z' },
      { id: 'pdf-1', title: 'Report', createdAt: '2026-12-09T11:00:00Z' },
    ];
    fetchMock.mockResolvedValueOnce(jsonResponse({ documents }));

    await expect(listPdfDocuments()).resolves.toEqual(documents);
    expect(fetchMock).toHaveBeenCalledWith(
      '/bff/pdf-documents',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('lists document assets and URL-encodes the document id', async () => {
    const asset: AssetSummary = {
      id: 'asset-1',
      documentId: 'doc 1/2',
      mimeType: 'application/pdf',
      byteSize: 128,
      width: null,
      height: null,
      sha256: 'a'.repeat(64),
      pageCount: 3,
    };
    fetchMock.mockResolvedValueOnce(jsonResponse({ assets: [asset] }));

    await expect(listDocumentAssets('doc 1/2')).resolves.toEqual([asset]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/documents/doc%201%2F2/assets',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });
});
