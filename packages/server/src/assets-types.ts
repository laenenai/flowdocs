/** Image formats allowed by the asset pipeline. */
export type AssetMimeType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/avif'
  | 'image/gif';

/** Responsive renditions served by the asset API. */
export type AssetVariantName = 'thumb' | 'medium' | 'full';

/** Variants that get their own encrypted object row. */
export type StoredAssetVariantName = Exclude<AssetVariantName, 'full'>;

/** Public metadata for one variant; never includes key material. */
export type AssetVariantSummary = {
  name: AssetVariantName;
  mimeType: AssetMimeType;
  byteSize: number;
  width: number;
  height: number;
  sha256: string;
};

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
  variants: AssetVariantSummary[];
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

/** One encrypted thumb/medium object. The full rendition lives on the asset. */
export type AssetVariantRecord = {
  assetId: string;
  documentId: string;
  variant: StoredAssetVariantName;
  storageKey: string;
  mimeType: AssetMimeType;
  byteSize: number;
  sha256: string;
  width: number;
  height: number;
  encryption: string;
  wrappedDek: string | null;
  keyVersion: number;
  provider: string;
  nonce: Buffer;
  tag: Buffer;
  createdAt: string;
};

export type InsertAssetVariantRecord = {
  assetId: string;
  variant: StoredAssetVariantName;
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
};

const VARIANT_ORDER: Record<AssetVariantName, number> = {
  thumb: 0,
  medium: 1,
  full: 2,
};

/** Stable small-to-large ordering for API responses. */
export function sortAssetVariants<T extends {name: AssetVariantName}>(
  variants: T[],
): T[] {
  return [...variants].sort(
    (left, right) => VARIANT_ORDER[left.name] - VARIANT_ORDER[right.name],
  );
}
