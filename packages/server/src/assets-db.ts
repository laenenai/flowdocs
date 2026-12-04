import type {
  AssetRecord,
  AssetSummary,
  AssetVariantRecord,
  AssetVariantSummary,
  InsertAssetRecord,
  InsertAssetVariantRecord,
  StoredAssetVariantName,
} from './assets-types.js';
import {sortAssetVariants} from './assets-types.js';
import {pool} from './db-pool.js';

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

type StoredVariantRow = {
  asset_id: string;
  variant: string;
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
  created_at: Date | string;
};

type AssetVariantRow = StoredVariantRow & {
  document_id: string;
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
    variants: [],
  };
}

function fullVariantOf(asset: AssetSummary): AssetVariantSummary {
  return {
    name: 'full',
    mimeType: asset.mimeType,
    byteSize: asset.byteSize,
    width: asset.width,
    height: asset.height,
    sha256: asset.sha256,
  };
}

function toVariantSummary(row: StoredVariantRow): AssetVariantSummary {
  return {
    name: row.variant as StoredAssetVariantName,
    mimeType: row.mime_type as AssetSummary['mimeType'],
    byteSize: Number(row.byte_size),
    width: row.width,
    height: row.height,
    sha256: row.sha256,
  };
}

function toVariantRecord(row: AssetVariantRow): AssetVariantRecord {
  return {
    assetId: row.asset_id,
    documentId: row.document_id,
    variant: row.variant as StoredAssetVariantName,
    storageKey: row.storage_key,
    mimeType: row.mime_type as AssetSummary['mimeType'],
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    encryption: row.encryption,
    wrappedDek: row.wrapped_dek,
    keyVersion: row.key_version,
    provider: row.provider,
    nonce: row.nonce,
    tag: row.tag,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

/** Combine the full rendition on the logical asset with its variant rows. */
export function assetSummaryWithVariants(
  asset: AssetSummary,
  variants: AssetVariantRecord[],
): AssetSummary {
  return {
    ...asset,
    variants: sortAssetVariants([
      fullVariantOf(asset),
      ...variants.map((variant) => ({
        name: variant.variant,
        mimeType: variant.mimeType,
        byteSize: variant.byteSize,
        width: variant.width,
        height: variant.height,
        sha256: variant.sha256,
      })),
    ]),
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

const VARIANT_COLUMNS = `v.asset_id, d.document_id, v.variant, v.storage_key,
  v.mime_type, v.byte_size, v.sha256, v.width, v.height, v.encryption,
  v.wrapped_dek, v.key_version, v.provider, v.nonce, v.tag, v.created_at`;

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
  return assetSummaryWithVariants(toSummary(result.rows[0]!), []);
}

export async function insertAssetVariant(
  record: InsertAssetVariantRecord,
): Promise<AssetVariantSummary> {
  const result = await pool.query<StoredVariantRow>(
    `INSERT INTO document_asset_variants
       (asset_id, variant, storage_key, mime_type, byte_size, sha256, width,
        height, encryption, wrapped_dek, key_version, provider, nonce, tag)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING asset_id, variant, storage_key, mime_type, byte_size, sha256,
               width, height, encryption, wrapped_dek, key_version, provider,
               nonce, tag, created_at`,
    [
      record.assetId,
      record.variant,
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
    ],
  );
  return toVariantSummary(result.rows[0]!);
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

/** Load one live thumb/medium row scoped to its owning document. */
export async function getAssetVariant(
  documentId: string,
  assetId: string,
  variant: StoredAssetVariantName,
): Promise<AssetVariantRecord | null> {
  const result = await pool.query<AssetVariantRow>(
    `SELECT ${VARIANT_COLUMNS}
       FROM document_asset_variants v
       JOIN document_assets d ON d.id = v.asset_id
      WHERE v.asset_id = $1
        AND v.variant = $2
        AND d.document_id = $3
        AND d.deleted_at IS NULL`,
    [assetId, variant, documentId],
  );
  const row = result.rows[0];
  return row === undefined ? null : toVariantRecord(row);
}

/** All live variant rows for a document, optionally narrowed to one asset. */
export async function listAssetVariants(
  documentId: string,
  assetId?: string,
): Promise<AssetVariantRecord[]> {
  const params: string[] = [documentId];
  let assetFilter = '';
  if (assetId !== undefined) {
    params.push(assetId);
    assetFilter = 'AND v.asset_id = $2';
  }
  const result = await pool.query<AssetVariantRow>(
    `SELECT ${VARIANT_COLUMNS}
       FROM document_asset_variants v
       JOIN document_assets d ON d.id = v.asset_id
      WHERE d.document_id = $1
        AND d.deleted_at IS NULL
        ${assetFilter}
      ORDER BY v.asset_id ASC, v.variant ASC`,
    params,
  );
  return result.rows.map(toVariantRecord);
}

export async function listAssets(
  documentId: string,
): Promise<AssetSummary[]> {
  const assets = await pool.query<AssetRow>(
    `SELECT ${SUMMARY_COLUMNS}
       FROM document_assets
      WHERE document_id = $1
        AND deleted_at IS NULL
      ORDER BY created_at ASC`,
    [documentId],
  );
  const variants = await listAssetVariants(documentId);
  const byAsset = new Map<string, AssetVariantRecord[]>();
  for (const variant of variants) {
    const rows = byAsset.get(variant.assetId) ?? [];
    rows.push(variant);
    byAsset.set(variant.assetId, rows);
  }
  return assets.rows.map((row) => {
    const summary = toSummary(row);
    return assetSummaryWithVariants(summary, byAsset.get(summary.id) ?? []);
  });
}

/**
 * Crypto-shred first: mark the row deleted and clear the wrapped DEK, then
 * delete every variant row so its wrapped DEK is gone too. Returns every
 * storage key for a best-effort ciphertext cleanup.
 */
export async function softDeleteAsset(
  documentId: string,
  assetId: string,
): Promise<{storageKeys: string[]} | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{storage_key: string}>(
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
    if (row === undefined) {
      await client.query('ROLLBACK');
      return null;
    }
    const variants = await client.query<{storage_key: string}>(
      `DELETE FROM document_asset_variants
        WHERE asset_id = $1
        RETURNING storage_key`,
      [assetId],
    );
    await client.query('COMMIT');
    return {
      storageKeys: [
        row.storage_key,
        ...variants.rows.map((variant) => variant.storage_key),
      ],
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Hard-delete the logical row (variant rows cascade). Used only to clean up a
 * failed upload before any caller can observe the asset.
 */
export async function hardDeleteAsset(assetId: string): Promise<void> {
  await pool.query('DELETE FROM document_assets WHERE id = $1', [assetId]);
}
