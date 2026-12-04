/**
 * Object storage contract for encrypted asset ciphertext.
 *
 * The store only ever receives ciphertext. Implementations must not expose
 * public URLs; reads go through the authenticated API proxy.
 */
export type StorageProvider = {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
  /**
   * Optional development/bootstrap step. S3 only creates the bucket when the
   * deployment explicitly opts in; local storage creates its directory.
   */
  ensureBucket?(): Promise<void>;
};
