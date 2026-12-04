/** Image formats allowed by the asset pipeline. */
export type AssetMimeType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/avif'
  | 'image/gif';

/** Public metadata returned to API callers; never includes key material. */
export type AssetSummary = {
  id: string;
  documentId: string;
  mimeType: AssetMimeType;
  byteSize: number;
  width: number;
  height: number;
  sha256: string;
  createdAt: string;
};

/** Full stored row, including the wrapped DEK needed for reads. */
export type AssetRecord = AssetSummary & {
  storageKey: string;
  encryption: string;
  wrappedDek: string | null;
  keyVersion: number;
  provider: string;
  nonce: Buffer;
  tag: Buffer;
  createdBy: string | null;
};

export type InsertAssetRecord = {
  id: string;
  documentId: string;
  storageKey: string;
  mimeType: AssetMimeType;
  byteSize: number;
  sha256: string;
  width: number;
  height: number;
  encryption: string;
  wrappedDek: string;
  keyVersion: number;
  provider: string;
  nonce: Buffer;
  tag: Buffer;
  createdBy: string | null;
};
