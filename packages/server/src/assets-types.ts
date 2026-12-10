/** Media types allowed by the asset pipeline. */
export type AssetMimeType =
  | 'image/jpeg'
  | 'image/png'
  | 'image/webp'
  | 'image/avif'
  | 'image/gif'
  | 'application/pdf';

/**
 * Hard upload limits for PDF assets. Every PDF is fully parsed at upload, so
 * the byte and page caps bound the work an untrusted file can cause.
 */
export const PDF_MAX_BYTES = 15 * 1024 * 1024;
export const PDF_MAX_PAGES = 500;

/**
 * PDF upload errors live in this shared module — unlike the image errors in
 * `assets.ts`, they are imported by the API error handler directly, so they
 * must be a stable, unmocked identity across every test that fakes the
 * asset pipeline.
 */

/** Thrown when bytes sniff as a PDF but cannot be parsed safely. */
export class MalformedPdfError extends Error {
  constructor(message = 'Malformed PDF', options?: ErrorOptions) {
    super(message, options);
    this.name = 'MalformedPdfError';
  }
}

/** Thrown when a PDF exceeds the configured page-count limit. */
export class PdfTooManyPagesError extends Error {
  constructor(message = 'PDF exceeds the page limit', options?: ErrorOptions) {
    super(message, options);
    this.name = 'PdfTooManyPagesError';
  }
}

/** Thrown when parser capacity and its bounded wait queue are exhausted. */
export class PdfParseBusyError extends Error {
  constructor(
    message = 'PDF parser is busy; retry later',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PdfParseBusyError';
  }
}

/** Thrown when isolated PDF parsing exceeds its hard wall-clock deadline. */
export class PdfParseTimeoutError extends Error {
  constructor(
    message = 'PDF parsing exceeded the hard deadline',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'PdfParseTimeoutError';
  }
}

/** Thrown when the isolated parser cannot start, crashes, or exits early. */
export class PdfParseWorkerError extends Error {
  constructor(message = 'PDF parse worker failed', options?: ErrorOptions) {
    super(message, options);
    this.name = 'PdfParseWorkerError';
  }
}

/** A PDF user-space rectangle: origin bottom-left, y up, in points. */
export type PdfBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/**
 * Page-1 geometry snapshot stored on PDF assets. The boxes are null when the
 * page-1 dictionaries could not be read; the stored width/height carry the
 * 612x792 fallback in that case.
 */
export type PdfAssetMetadata = {
  mediaBox: PdfBox | null;
  cropBox: PdfBox | null;
  rotation: number;
  userUnit: number;
};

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
  /** Present only for PDF assets; null when the asset is not a PDF. */
  pageCount?: number | null;
  pdfMetadata?: PdfAssetMetadata | null;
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
  /** Null for image assets; the parsed page count for PDFs. */
  pageCount: number | null;
  /** Null for image assets; the page-1 geometry snapshot for PDFs. */
  pdfMetadata: PdfAssetMetadata | null;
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
