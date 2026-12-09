import {pool} from '../db-pool.js';

/**
 * Load the SHA-256 hash of every live asset in a document. Soft-deleted rows
 * are excluded so the canonical projection can never reference bytes that are
 * no longer served.
 */
export async function loadCanonicalAssetHashes(
  documentId: string,
): Promise<Map<string, string>> {
  const result = await pool.query<{id: string; sha256: string}>(
    `SELECT id, sha256
       FROM document_assets
      WHERE document_id = $1
        AND deleted_at IS NULL`,
    [documentId],
  );
  return new Map(result.rows.map((row) => [row.id, row.sha256]));
}
