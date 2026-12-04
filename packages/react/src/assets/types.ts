/** Responsive renditions served by the host asset API. */
export type AssetVariantName = 'thumb' | 'medium' | 'full';

/** Public metadata for one rendition; never includes key material or URLs. */
export type AssetVariantSummary = {
  name: AssetVariantName;
  mimeType: string;
  byteSize: number;
  width: number;
  height: number;
  sha256: string;
};

/**
 * Metadata returned by the host asset API after an image upload. The document
 * itself only stores `assetId`, `alt`, `width`, and `height`; everything here
 * is descriptive and may be trusted for layout hints.
 */
export type AssetSummary = {
  id: string;
  documentId?: string;
  mimeType: string;
  byteSize: number;
  width: number | null;
  height: number | null;
  sha256: string;
  createdAt?: string;
  /**
   * Available renditions. `full` is always present; `thumb`/`medium` are
   * omitted for formats that stay full-only (for example GIF and AVIF).
   */
  variants?: AssetVariantSummary[];
};

/**
 * Host-supplied adapter for encrypted document assets.
 *
 * `upload` posts the original file and returns the server metadata. `fetch`
 * downloads the decrypted bytes for one rendition with the host's credentials;
 * the editor turns the returned blob into a short-lived object URL and only
 * requests `full` when the lightbox opens. When the adapter is absent the
 * editor still renders image nodes, but shows an unavailable placeholder
 * instead of fetching.
 */
export type AssetsConfig = {
  upload: (file: File) => Promise<AssetSummary>;
  fetch: (
    assetId: string,
    variant: AssetVariantName,
    signal?: AbortSignal,
  ) => Promise<Blob>;
  /** Maximum accepted upload size in bytes. Defaults to 10 MiB. */
  maxBytes?: number;
};
