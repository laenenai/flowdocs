import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import sharp, {type Metadata} from 'sharp';

import {
  ASSET_ENCRYPTION_SCHEME,
  assetDekWrapContext,
  assetEncryptionContext,
  decryptAsset,
  encryptAsset,
  legacyAssetDekWrapContext,
  legacyAssetEncryptionContext,
  parseAssetEnvelope,
} from './assets-crypto.js';
import {
  assetSummaryWithVariants,
  getAsset,
  getAssetVariant,
  hardDeleteAsset,
  insertAsset,
  insertAssetVariant,
  listAssetVariants,
  softDeleteAsset,
} from './assets-db.js';
import type {
  AssetMimeType,
  AssetRecord,
  AssetSummary,
  AssetVariantName,
  AssetVariantSummary,
  StoredAssetVariantName,
} from './assets-types.js';
import {sortAssetVariants} from './assets-types.js';
import {
  applyAssetOutputFormat,
  assetOutputMatchesMime,
  generateAssetVariants,
} from './assets-variants.js';
import {getKeyProvider, unwrapKeyWithProvider} from './crypto.js';
import {env} from './env.js';
import {getStorageProvider} from './storage.js';

const ASSET_DEK_BYTES = 32;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

type StoredAssetObject = Pick<
  AssetRecord,
  | 'storageKey'
  | 'mimeType'
  | 'byteSize'
  | 'sha256'
  | 'width'
  | 'height'
  | 'wrappedDek'
  | 'keyVersion'
  | 'provider'
  | 'nonce'
  | 'tag'
>;

type PreparedAssetObject = StoredAssetObject & {
  variant: AssetVariantName;
  envelope: Buffer;
  wrappedDek: string;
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
    case 'heif':
      // Sharp (>=0.35) reports AVIF as heif + av1, both as input metadata and
      // as output format. HEIC (hevc) is not in our allowlist.
      return metadata.compression === 'av1' ? 'image/avif' : null;
    default:
      return null;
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

    const pipeline = applyAssetOutputFormat(
      sharp(input, inputOptions).rotate(),
      mimeType,
    );
    const {data, info} = await pipeline.toBuffer({resolveWithObject: true});

    if (!assetOutputMatchesMime(info.format, mimeType)) {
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
    variants: [],
  };
}

async function prepareAssetObject(
  assetId: string,
  documentId: string,
  variant: AssetVariantName,
  source: {
    data: Buffer;
    mimeType: AssetMimeType;
    width: number;
    height: number;
    sha256: string;
  },
): Promise<PreparedAssetObject> {
  const storageKey = `documents/${documentId}/assets/${assetId}/${variant}`;
  const context = assetEncryptionContext(
    assetId,
    documentId,
    source.mimeType,
    source.data.length,
    variant,
  );
  const dek = randomBytes(ASSET_DEK_BYTES);
  const wrapped = await getKeyProvider().wrapKey(
    dek,
    assetDekWrapContext(assetId, variant),
  );
  const envelope = encryptAsset(dek, source.data, context);
  const parsed = parseAssetEnvelope(envelope);
  return {
    variant,
    storageKey,
    mimeType: source.mimeType,
    byteSize: source.data.length,
    width: source.width,
    height: source.height,
    sha256: source.sha256,
    envelope,
    nonce: parsed.nonce,
    tag: parsed.tag,
    wrappedDek: wrapped.wrapped,
    keyVersion: wrapped.keyVersion,
    provider: wrapped.provider,
  };
}

export async function storeProcessedAsset(
  documentId: string,
  processed: ProcessedImage,
  options: {assetId?: string; createdBy?: string | null} = {},
): Promise<AssetSummary> {
  if (options.assetId !== undefined && !UUID_RE.test(options.assetId)) {
    throw new Error('Invalid asset id');
  }
  const generated = await generateAssetVariants(processed);
  const assetId = options.assetId ?? randomUUID();
  const createdBy = options.createdBy ?? null;

  const fullObject = await prepareAssetObject(
    assetId,
    documentId,
    'full',
    processed,
  );
  const variantObjects = await Promise.all(
    generated.map((variant) =>
      prepareAssetObject(assetId, documentId, variant.name, variant),
    ),
  );
  const objects = [fullObject, ...variantObjects];
  const storage = getStorageProvider();

  try {
    // Upload every object before the logical row becomes visible. Any failure
    // below removes every object and the logical row, not just the last one.
    for (const object of objects) {
      await storage.put(
        object.storageKey,
        object.envelope,
        'application/octet-stream',
      );
    }

    const fullRecord = await insertAsset({
      id: assetId,
      documentId,
      storageKey: fullObject.storageKey,
      mimeType: fullObject.mimeType,
      byteSize: fullObject.byteSize,
      sha256: fullObject.sha256,
      width: fullObject.width,
      height: fullObject.height,
      encryption: ASSET_ENCRYPTION_SCHEME,
      wrappedDek: fullObject.wrappedDek,
      keyVersion: fullObject.keyVersion,
      provider: fullObject.provider,
      nonce: fullObject.nonce,
      tag: fullObject.tag,
      createdBy,
    });

    const variantSummaries: AssetVariantSummary[] = [];
    for (const object of variantObjects) {
      variantSummaries.push(
        await insertAssetVariant({
          assetId,
          variant: object.variant as StoredAssetVariantName,
          storageKey: object.storageKey,
          mimeType: object.mimeType,
          byteSize: object.byteSize,
          sha256: object.sha256,
          width: object.width,
          height: object.height,
          encryption: ASSET_ENCRYPTION_SCHEME,
          wrappedDek: object.wrappedDek,
          keyVersion: object.keyVersion,
          provider: object.provider,
          nonce: object.nonce,
          tag: object.tag,
        }),
      );
    }

    return {
      ...fullRecord,
      variants: sortAssetVariants([
        ...fullRecord.variants,
        ...variantSummaries,
      ]),
    };
  } catch (error) {
    await Promise.all(
      objects.map((object) =>
        storage.delete(object.storageKey).catch((cleanupError: unknown) => {
          console.warn(
            'Could not clean up an asset object after a failed upload:',
            cleanupError instanceof Error
              ? cleanupError.message
              : cleanupError,
          );
        }),
      ),
    );
    // Cascade removes any variant rows that were already inserted.
    await hardDeleteAsset(assetId).catch((cleanupError: unknown) => {
      console.warn(
        'Could not clean up asset metadata after a failed upload:',
        cleanupError instanceof Error ? cleanupError.message : cleanupError,
      );
    });
    throw error;
  }
}

export async function uploadAsset(
  documentId: string,
  input: Buffer,
  createdBy: string | null = null,
): Promise<AssetSummary> {
  return storeProcessedAsset(documentId, await processImage(input), {createdBy});
}

async function decryptStoredObject(
  documentId: string,
  assetId: string,
  variant: AssetVariantName,
  object: StoredAssetObject,
  envelope: Buffer,
  wrapContext: string,
  encryptionContext: Buffer,
): Promise<Buffer> {
  if (object.wrappedDek === null) {
    throw new Error('Asset is missing its wrapped DEK');
  }
  const dek = await unwrapKeyWithProvider(
    {
      wrapped: object.wrappedDek,
      keyVersion: object.keyVersion,
      provider: object.provider,
    },
    wrapContext,
  );
  const bytes = decryptAsset(envelope, dek, encryptionContext);
  if (bytes.length !== object.byteSize) {
    throw new Error('Asset length does not match metadata');
  }
  const hash = createHash('sha256').update(bytes).digest();
  const expected = Buffer.from(object.sha256, 'hex');
  if (expected.length !== hash.length || !timingSafeEqual(hash, expected)) {
    throw new Error('Asset SHA-256 does not match metadata');
  }
  return bytes;
}

async function readStoredObject(
  documentId: string,
  assetId: string,
  variant: AssetVariantName,
  object: StoredAssetObject,
): Promise<Buffer> {
  if (object.wrappedDek === null) {
    throw new Error('Asset is missing its wrapped DEK');
  }
  const envelope = await getStorageProvider().get(object.storageKey);
  const parsed = parseAssetEnvelope(envelope);
  if (!parsed.nonce.equals(object.nonce) || !parsed.tag.equals(object.tag)) {
    throw new Error('Asset envelope header does not match metadata');
  }

  const attempts = [
    {
      encryptionContext: assetEncryptionContext(
        assetId,
        documentId,
        object.mimeType,
        object.byteSize,
        variant,
      ),
      wrapContext: assetDekWrapContext(assetId, variant),
    },
  ];
  // Only the full rendition existed before variants. Keep reading those old
  // objects, but never let a thumb/medium request fall back to legacy AAD.
  if (variant === 'full') {
    attempts.push({
      encryptionContext: legacyAssetEncryptionContext(
        assetId,
        documentId,
        object.mimeType,
        object.byteSize,
      ),
      wrapContext: legacyAssetDekWrapContext(assetId),
    });
  }

  let lastError: unknown;
  for (const attempt of attempts) {
    try {
      return await decryptStoredObject(
        documentId,
        assetId,
        variant,
        object,
        envelope,
        attempt.wrapContext,
        attempt.encryptionContext,
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Asset decryption failed');
}

/**
 * Read and verify one asset rendition. Any failure (missing row/object, bad
 * header, wrong AAD, length mismatch, SHA-256 mismatch) becomes a 404 and never
 * returns partial plaintext.
 */
export async function readAsset(
  documentId: string,
  assetId: string,
  variant: AssetVariantName = 'full',
): Promise<DecryptedAsset> {
  let fullRecord: AssetRecord;
  let selected: StoredAssetObject;

  if (variant === 'full') {
    const record = await getAsset(documentId, assetId);
    if (record === null || record.wrappedDek === null) {
      throw new AssetNotFoundError();
    }
    fullRecord = record;
    selected = record;
  } else {
    const record = await getAssetVariant(documentId, assetId, variant);
    if (record === null || record.wrappedDek === null) {
      throw new AssetNotFoundError();
    }
    const full = await getAsset(documentId, assetId);
    if (full === null || full.wrappedDek === null) {
      throw new AssetNotFoundError();
    }
    fullRecord = full;
    selected = record;
  }

  try {
    const variantRecords = await listAssetVariants(documentId, assetId);
    const summary = assetSummaryWithVariants(
      summaryOf(fullRecord),
      variantRecords,
    );
    const bytes = await readStoredObject(
      documentId,
      assetId,
      variant,
      selected,
    );
    return {
      bytes,
      mimeType: selected.mimeType,
      sha256: selected.sha256,
      byteSize: selected.byteSize,
      asset: summary,
    };
  } catch (error) {
    if (error instanceof AssetNotFoundError) {
      throw error;
    }
    // Deliberately hide storage/crypto failure details from callers.
    throw new AssetNotFoundError();
  }
}

/** Crypto-shred the rows first, then best-effort delete every ciphertext. */
export async function deleteAsset(
  documentId: string,
  assetId: string,
): Promise<void> {
  const deleted = await softDeleteAsset(documentId, assetId);
  if (deleted === null) {
    throw new AssetNotFoundError();
  }
  await Promise.all(
    deleted.storageKeys.map((storageKey) =>
      getStorageProvider()
        .delete(storageKey)
        .catch((error) => {
          // The asset is already unusable; garbage collection can retry later.
          console.warn(
            'Could not delete asset object:',
            error instanceof Error ? error.message : error,
          );
        }),
    ),
  );
}

/** Fail closed at startup if storage cannot be constructed. */
export async function assertStorageConfigured(): Promise<void> {
  await getStorageProvider().ensureBucket?.();
}
