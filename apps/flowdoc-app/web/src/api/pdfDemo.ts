import type { AssetSummary } from 'flowdoc';

import { apiRequest, requireBody } from './client';

export { fetchDocumentAsset, uploadDocumentAsset } from './client';

export type PdfDocumentSummary = {
  id: string;
  title: string;
  createdAt?: string;
};

/** Creates a standalone, non-tree document owned by the signed-in caller. */
export async function createPdfDocument(
  title: string,
): Promise<PdfDocumentSummary> {
  const response = await apiRequest<PdfDocumentSummary>('/bff/pdf-documents', {
    method: 'POST',
    body: JSON.stringify({ title }),
  });
  return requireBody(response);
}

/** Lists only the standalone PDF documents visible to the signed-in caller. */
export async function listPdfDocuments(): Promise<PdfDocumentSummary[]> {
  const response = await apiRequest<{ documents: PdfDocumentSummary[] }>(
    '/bff/pdf-documents',
  );
  return requireBody(response).documents;
}

/** Lists live assets without exposing storage keys or encryption material. */
export async function listDocumentAssets(
  documentId: string,
): Promise<AssetSummary[]> {
  const response = await apiRequest<{ assets: AssetSummary[] }>(
    `/api/documents/${encodeURIComponent(documentId)}/assets`,
  );
  return requireBody(response).assets;
}
