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
};

/**
 * Host-supplied adapter for encrypted document assets.
 *
 * `upload` posts the original file and returns the server metadata. `fetch`
 * downloads the decrypted image bytes with the host's credentials; the editor
 * turns the returned blob into a short-lived object URL. When the adapter is
 * absent the editor still renders image nodes, but shows an unavailable
 * placeholder instead of fetching.
 */
export type AssetsConfig = {
  upload: (file: File) => Promise<AssetSummary>;
  fetch: (assetId: string, signal?: AbortSignal) => Promise<Blob>;
  /** Maximum accepted upload size in bytes. Defaults to 10 MiB. */
  maxBytes?: number;
};
