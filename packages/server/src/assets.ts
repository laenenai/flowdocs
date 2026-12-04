import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import sharp, {type Metadata} from 'sharp';

import {
  ASSET_ENCRYPTION_SCHEME,
  assetEncryptionContext,
  decryptAsset,
  encryptAsset,
  parseAssetEnvelope,
} from './assets-crypto.js';
import {
  getAsset,
  insertAsset,
  softDeleteAsset,
} from './assets-db.js';
import type {AssetMimeType, AssetSummary} from './assets-types.js';
import {getKeyProvider, unwrapKeyWithProvider} from './crypto.js';
import {env} from './env.js';
import {getStorageProvider} from './storage.js';

const ASSET_DEK_BYTES = 32;

export class AssetTooLargeError extends Error {
  constructor(message = 'Asset is too large', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AssetTooLargeError';
  }
}

export class UnsupportedImageError extends Error {
  constructor(
    message = 'Unsupported or malformed image',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'UnsupportedImageError';
  }
}

export class AssetNotFoundError extends Error {
  constructor(message = 'Asset not found') {
    super(message);
    this.name = 'AssetNotFoundError';
  }
}

export type ImageLimits = {
  maxBytes: number;
  maxPixels: number;
};

export type ProcessedImage = {
  data: Buffer;
  mimeType: AssetMimeType;
  width: number;
  height: number;
  sha256: string;
};

export type DecryptedAsset = {
  bytes: Buffer;
  mimeType: AssetMimeType;
  sha256: string;
  byteSize: number;
  asset: AssetSummary;
};

function mimeFromMetadata(metadata: Metadata): AssetMimeType | null {
  switch (metadata.format) {
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'avif':
      return 'image/avif';
    case 'heif':
      // Sharp reports AVIF as heif + av1. HEIC (hevc) is not in our allowlist.
      return metadata.compression === 'av1' ? 'image/avif' : null;
    default:
      return null;
  }
}

function outputMatchesMime(
  format: string | undefined,
  mimeType: AssetMimeType,
): boolean {
  switch (mimeType) {
    case 'image/jpeg':
      return format === 'jpeg';
    case 'image/png':
      return format === 'png';
    case 'image/webp':
      return format === 'webp';
    case 'image/gif':
      return format === 'gif';
    case 'image/avif':
      return format === 'heif' || format === 'avif';
  }
}

function applyOutputFormat(pipeline: sharp.Sharp, mimeType: AssetMimeType) {
  switch (mimeType) {
    case 'image/jpeg':
      return pipeline.jpeg({quality: 90});
    case 'image/png':
      return pipeline.png();
    case 'image/webp':
      return pipeline.webp();
    case 'image/gif':
      return pipeline.gif();
    case 'image/avif':
      return pipeline.avif({quality: 55});
  }
}

function resolveLimits(limits: Partial<ImageLimits>): ImageLimits {
  return {
    maxBytes: limits.maxBytes ?? env.ASSET_MAX_BYTES,
    maxPixels: limits.maxPixels ?? env.ASSET_MAX_PIXELS,
  };
}

/**
 * Detect the real format from bytes, auto-orient, strip all metadata by
 * re-encoding, and verify the output. Request headers are never consulted.
 */
export async function processImage(
  input: Buffer,
  limits: Partial<ImageLimits> = {},
): Promise<ProcessedImage> {
  const {maxBytes, maxPixels} = resolveLimits(limits);
  if (!Buffer.isBuffer(input) || input.length === 0) {
    throw new UnsupportedImageError('Image body is empty');
  }
  if (input.length > maxBytes) {
    throw new AssetTooLargeError();
  }

  const inputOptions = {
    failOn: 'error' as const,
    limitInputPixels: maxPixels,
  };

  try {
    const metadata = await sharp(input, inputOptions).metadata();
    const mimeType = mimeFromMetadata(metadata);
    if (mimeType === null) {
      throw new UnsupportedImageError();
    }

    const pipeline = applyOutputFormat(
      sharp(input, inputOptions).rotate(),
      mimeType,
    );
    const {data, info} = await pipeline.toBuffer({resolveWithObject: true});

    if (!outputMatchesMime(info.format, mimeType)) {
      throw new UnsupportedImageError('Image output format did not match');
    }
    if (info.width <= 0 || info.height <= 0) {
      throw new UnsupportedImageError('Image has invalid dimensions');
    }
    if (info.width * info.height > maxPixels) {
      throw new UnsupportedImageError('Image exceeds the pixel limit');
    }
    if (data.length === 0) {
      throw new UnsupportedImageError('Image output is empty');
    }
    if (data.length > maxBytes) {
      throw new AssetTooLargeError(
        'Processed image exceeds the configured size limit',
      );
    }

    return {
      data: Buffer.from(data),
      mimeType,
      width: info.width,
      height: info.height,
      sha256: createHash('sha256').update(data).digest('hex'),
    };
  } catch (error) {
    if (
      error instanceof AssetTooLargeError ||
      error instanceof UnsupportedImageError
    ) {
      throw error;
    }
    throw new UnsupportedImageError('Malformed or unsupported image', {
      cause: error,
    });
  }
}

function wrapContext(assetId: string): string {
  return `asset-dek:v1:${assetId}`;
}

function summaryOf(record: AssetSummary): AssetSummary {
  return {
    id: record.id,
    documentId: record.documentId,
    mimeType: record.mimeType,
    byteSize: record.byteSize,
    width: record.width,
    height: record.height,
    sha256: record.sha256,
    createdAt: record.createdAt,
  };
}

export async function uploadAsset(
  documentId: string,
  input: Buffer,
  createdBy: string | null = null,
): Promise<AssetSummary> {
  const processed = await processImage(input);
  const assetId = randomUUID();
  const storageKey = `documents/${documentId}/assets/${assetId}`;
  const context = assetEncryptionContext(
    assetId,
    documentId,
    processed.mimeType,
    processed.data.length,
  );
  const dek = randomBytes(ASSET_DEK_BYTES);
  const wrapped = await getKeyProvider().wrapKey(dek, wrapContext(assetId));
  const envelope = encryptAsset(dek, processed.data, context);
  const parsed = parseAssetEnvelope(envelope);
  const storage = getStorageProvider();

  // Upload before insert: the row is only visible once its ciphertext exists.
  await storage.put(storageKey, envelope, 'application/octet-stream');
  try {
    return await insertAsset({
      id: assetId,
      documentId,
      storageKey,
      mimeType: processed.mimeType,
      byteSize: processed.data.length,
      sha256: processed.sha256,
      width: processed.width,
      height: processed.height,
      encryption: ASSET_ENCRYPTION_SCHEME,
      wrappedDek: wrapped.wrapped,
      keyVersion: wrapped.keyVersion,
      provider: wrapped.provider,
      nonce: parsed.nonce,
      tag: parsed.tag,
      createdBy,
    });
  } catch (error) {
    // Never leave an orphan object when the metadata insert fails.
    await storage.delete(storageKey).catch(() => undefined);
    throw error;
  }
}

/**
 * Read and verify one asset. Any failure (missing row/object, bad header,
 * wrong AAD, length mismatch, SHA-256 mismatch) becomes a 404 and never
 * returns partial plaintext.
 */
export async function readAsset(
  documentId: string,
  assetId: string,
): Promise<DecryptedAsset> {
  const record = await getAsset(documentId, assetId);
  if (record === null || record.wrappedDek === null) {
    throw new AssetNotFoundError();
  }

  try {
    const envelope = await getStorageProvider().get(record.storageKey);
    const parsed = parseAssetEnvelope(envelope);
    if (
      !parsed.nonce.equals(record.nonce) ||
      !parsed.tag.equals(record.tag)
    ) {
      throw new Error('Asset envelope header does not match metadata');
    }
    const dek = await unwrapKeyWithProvider(
      {
        wrapped: record.wrappedDek,
        keyVersion: record.keyVersion,
        provider: record.provider,
      },
      wrapContext(assetId),
    );
    const context = assetEncryptionContext(
      record.id,
      record.documentId,
      record.mimeType,
      record.byteSize,
    );
    const bytes = decryptAsset(envelope, dek, context);
    if (bytes.length !== record.byteSize) {
      throw new Error('Asset length does not match metadata');
    }
    const hash = createHash('sha256').update(bytes).digest();
    const expected = Buffer.from(record.sha256, 'hex');
    if (
      expected.length !== hash.length ||
      !timingSafeEqual(hash, expected)
    ) {
      throw new Error('Asset SHA-256 does not match metadata');
    }
    return {
      bytes,
      mimeType: record.mimeType,
      sha256: record.sha256,
      byteSize: record.byteSize,
      asset: summaryOf(record),
    };
  } catch (error) {
    if (error instanceof AssetNotFoundError) {
      throw error;
    }
    // Deliberately hide storage/crypto failure details from callers.
    throw new AssetNotFoundError();
  }
}

/** Crypto-shred the row first, then best-effort delete the ciphertext. */
export async function deleteAsset(
  documentId: string,
  assetId: string,
): Promise<void> {
  const deleted = await softDeleteAsset(documentId, assetId);
  if (deleted === null) {
    throw new AssetNotFoundError();
  }
  try {
    await getStorageProvider().delete(deleted.storageKey);
  } catch (error) {
    // The asset is already unusable; garbage collection can retry later.
    console.warn(
      'Could not delete asset object:',
      error instanceof Error ? error.message : error,
    );
  }
}

/** Fail closed at startup if storage cannot be constructed. */
export async function assertStorageConfigured(): Promise<void> {
  await getStorageProvider().ensureBucket?.();
}
