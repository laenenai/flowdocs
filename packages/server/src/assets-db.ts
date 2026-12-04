import {pool} from './db-pool.js';
import type {
  AssetRecord,
  AssetSummary,
  InsertAssetRecord,
} from './assets-types.js';

type AssetRow = {
  id: string;
  document_id: string;
  storage_key: string;
  mime_type: string;
  byte_size: string | number;
  sha256: string;
  width: number;
  height: number;
  encryption: string;
  wrapped_dek: string | null;
  key_version: number;
  provider: string;
  nonce: Buffer;
  tag: Buffer;
  created_by: string | null;
  created_at: Date | string;
};

function toSummary(row: AssetRow): AssetSummary {
  return {
    id: row.id,
    documentId: row.document_id,
    mimeType: row.mime_type as AssetSummary['mimeType'],
    byteSize: Number(row.byte_size),
    width: row.width,
    height: row.height,
    sha256: row.sha256,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function toRecord(row: AssetRow): AssetRecord {
  return {
    ...toSummary(row),
    storageKey: row.storage_key,
    encryption: row.encryption,
    wrappedDek: row.wrapped_dek,
    keyVersion: row.key_version,
    provider: row.provider,
    nonce: row.nonce,
    tag: row.tag,
    createdBy: row.created_by,
  };
}

const SUMMARY_COLUMNS = `id, document_id, storage_key, mime_type, byte_size,
  sha256, width, height, encryption, wrapped_dek, key_version, provider,
  nonce, tag, created_by, created_at`;

export async function insertAsset(
  record: InsertAssetRecord,
): Promise<AssetSummary> {
  const result = await pool.query<AssetRow>(
    `INSERT INTO document_assets
       (id, document_id, storage_key, mime_type, byte_size, sha256, width,
        height, encryption, wrapped_dek, key_version, provider, nonce, tag,
        created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
             $15)
     RETURNING ${SUMMARY_COLUMNS}`,
    [
      record.id,
      record.documentId,
      record.storageKey,
      record.mimeType,
      record.byteSize,
      record.sha256,
      record.width,
      record.height,
      record.encryption,
      record.wrappedDek,
      record.keyVersion,
      record.provider,
      record.nonce,
      record.tag,
      record.createdBy,
    ],
  );
  return toSummary(result.rows[0]!);
}

/** Load a live (not soft-deleted) asset row. */
export async function getAsset(
  documentId: string,
  assetId: string,
): Promise<AssetRecord | null> {
  const result = await pool.query<AssetRow>(
    `SELECT ${SUMMARY_COLUMNS}
       FROM document_assets
      WHERE id = $1
        AND document_id = $2
        AND deleted_at IS NULL`,
    [assetId, documentId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toRecord(row);
}

export async function listAssets(
  documentId: string,
): Promise<AssetSummary[]> {
  const result = await pool.query<AssetRow>(
    `SELECT ${SUMMARY_COLUMNS}
       FROM document_assets
      WHERE document_id = $1
        AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    [documentId],
  );
  return result.rows.map(toSummary);
}

/**
 * Crypto-shred first: mark the row deleted and clear the wrapped DEK before
 * the object delete runs. Returns the storage key for a best-effort cleanup.
 */
export async function softDeleteAsset(
  documentId: string,
  assetId: string,
): Promise<{storageKey: string} | null> {
  const result = await pool.query<{storage_key: string}>(
    `UPDATE document_assets
        SET deleted_at = now(),
            wrapped_dek = NULL
      WHERE id = $1
        AND document_id = $2
        AND deleted_at IS NULL
      RETURNING storage_key`,
    [assetId, documentId],
  );
  const row = result.rows[0];
  return row === undefined ? null : {storageKey: row.storage_key};
}
