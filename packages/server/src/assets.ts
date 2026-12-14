import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';

import sharp, {type Metadata} from 'sharp';

import {
  AssetTooLargeError,
  looksLikePdf,
  parsePdfIsolated,
  PDF_PARSE_BUDGET_MS,
  type ProcessedPdf,
} from './pdf-parse.js';
export {
  AssetTooLargeError,
  looksLikePdf,
  PDF_PARSE_BUDGET_MS,
  processPdf,
} from './pdf-parse.js';
export type {PdfLimits, ProcessedPdf} from './pdf-parse.js';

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
  activateAsset,
  assetSummaryWithVariants,
  claimAsset,
  getAsset,
  getAssetVariant,
  insertAssetVariant,
  listAssetVariants,
  releaseAssetClaim,
  softDeleteAsset,
} from './assets-db.js';
import type {
  AssetMimeType,
  AssetRecord,
  AssetSummary,
  AssetVariantName,
  AssetVariantSummary,
  PdfAssetMetadata,
  StoredAssetVariantName,
} from './assets-types.js';
import {
  PDF_MAX_BYTES,
  PDF_MAX_PAGES,
  sortAssetVariants,
} from './assets-types.js';
import {
  applyAssetOutputFormat,
  assetOutputMatchesMime,
  generateAssetVariants,
  type GeneratedAssetVariant,
} from './assets-variants.js';
import {getKeyProvider, unwrapKeyWithProvider} from './crypto.js';
import {env} from './env.js';
import {getStorageProvider} from './storage.js';
import {operationalError} from './observability.js';

const ASSET_DEK_BYTES = 32;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * A caller-supplied asset id is already used. Ids are global primary keys, so
 * this also covers an id owned by a different document.
 */
export class AssetIdConflictError extends Error {
  constructor(message = 'Asset id already exists', options?: ErrorOptions) {
    super(message, options);
    this.name = 'AssetIdConflictError';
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
    ...(record.pageCount === undefined ? {} : {pageCount: record.pageCount}),
    ...(record.pdfMetadata === undefined
      ? {}
      : {pdfMetadata: record.pdfMetadata}),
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
  attemptId: string,
): Promise<PreparedAssetObject> {
  // Attempt-scoped so a stale cleanup can only ever delete objects written by
  // its own attempt, never a replacement that reused the asset id.
  const storageKey = `documents/${documentId}/assets/${assetId}/${attemptId}/${variant}`;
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

/** The normalized shape both processed kinds map onto for storage. */
type PreparedAssetSource = {
  data: Buffer;
  mimeType: AssetMimeType;
  width: number;
  height: number;
  sha256: string;
  pageCount: number | null;
  pdfMetadata: PdfAssetMetadata | null;
};

export async function storeProcessedAsset(
  documentId: string,
  processed: ProcessedImage | ProcessedPdf,
  options: {assetId?: string; createdBy?: string | null} = {},
): Promise<AssetSummary> {
  if (options.assetId !== undefined && !UUID_RE.test(options.assetId)) {
    throw new Error('Invalid asset id');
  }
  let source: PreparedAssetSource;
  let generated: GeneratedAssetVariant[];
  if ('mimeType' in processed) {
    generated = await generateAssetVariants(processed);
    source = {
      data: processed.data,
      mimeType: processed.mimeType,
      width: processed.width,
      height: processed.height,
      sha256: processed.sha256,
      pageCount: null,
      pdfMetadata: null,
    };
  } else {
    // PDFs are full-only: sharp never runs on the bytes, and no thumb/medium
    // variants are generated. The client renders its own page-1 thumbnail.
    generated = [];
    source = {
      data: processed.bytes,
      mimeType: 'application/pdf',
      width: processed.width,
      height: processed.height,
      sha256: createHash('sha256').update(processed.bytes).digest('hex'),
      pageCount: processed.pageCount,
      pdfMetadata: processed.metadata,
    };
  }
  const assetId = options.assetId ?? randomUUID();
  const createdBy = options.createdBy ?? null;
  const attemptId = randomUUID();

  const fullObject = await prepareAssetObject(
    assetId,
    documentId,
    'full',
    source,
    attemptId,
  );
  const variantObjects = await Promise.all(
    generated.map((variant) =>
      prepareAssetObject(
        assetId,
        documentId,
        variant.name,
        variant,
        attemptId,
      ),
    ),
  );
  const objects = [fullObject, ...variantObjects];
  const storage = getStorageProvider();
  const claimFence = {
    documentId,
    wrappedDek: fullObject.wrappedDek,
    nonce: fullObject.nonce,
  };

  // Claim the id atomically before any storage write. The unique primary key
  // is the concurrency gate: a same-id caller loses here and never reaches the
  // shared, deterministic storage keys, so it cannot overwrite ciphertext that
  // belongs to another document. The claim row is soft-deleted and therefore
  // invisible until every object and variant is stored and activateAsset runs.
  const claimed = await claimAsset({
    id: assetId,
    documentId,
    storageKey: fullObject.storageKey,
    mimeType: fullObject.mimeType,
    byteSize: fullObject.byteSize,
    sha256: fullObject.sha256,
    width: fullObject.width,
    height: fullObject.height,
    pageCount: source.pageCount,
    pdfMetadata: source.pdfMetadata,
    encryption: ASSET_ENCRYPTION_SCHEME,
    wrappedDek: fullObject.wrappedDek,
    keyVersion: fullObject.keyVersion,
    provider: fullObject.provider,
    nonce: fullObject.nonce,
    tag: fullObject.tag,
    createdBy,
  });
  if (claimed === null) {
    throw new AssetIdConflictError();
  }

  try {
    // Upload every object before the logical row becomes visible.
    for (const object of objects) {
      await storage.put(
        object.storageKey,
        object.envelope,
        'application/octet-stream',
      );
    }

    const variantSummaries: AssetVariantSummary[] = [];
    for (const object of variantObjects) {
      const insertedVariant = await insertAssetVariant(
        {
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
        },
        claimFence,
      );
      if (insertedVariant === null) {
        throw new Error('Asset claim is no longer active');
      }
      variantSummaries.push(insertedVariant);
    }

    // Only the claim owner reaches this point, so the row and the objects are
    // unambiguously ours to activate. The fence re-checks the claim identity.
    const activated = await activateAsset(
      assetId,
      claimFence.documentId,
      claimFence.wrappedDek,
      claimFence.nonce,
    );
    const fullVariant: AssetVariantSummary = {
      name: 'full',
      mimeType: activated.mimeType,
      byteSize: activated.byteSize,
      width: activated.width,
      height: activated.height,
      sha256: activated.sha256,
    };
    // Return the public summary shape only; `activated` is an AssetRecord with
    // internal key material (storage key, wrapped DEK, nonce, tag).
    return {
      ...summaryOf(activated),
      variants: sortAssetVariants([fullVariant, ...variantSummaries]),
    };
  } catch (error) {
    // The id is still claimed here, so no concurrent writer can be using these
    // document-scoped keys. Remove every object this call uploaded, then
    // release the claim with a fenced delete: if a document cascade or an
    // operator already removed it and another caller reused the id, the fence
    // makes this a no-op instead of deleting the replacement row. A crash
    // before cleanup leaves an invisible soft-deleted row; sweep only claims
    // older than the request timeout.
    await Promise.all(
      objects.map((object) =>
        storage.delete(object.storageKey).catch((cleanupError: unknown) => {
          operationalError('StorageCleanupFailed');
        }),
      ),
    );
    await releaseAssetClaim(
      assetId,
      claimFence.documentId,
      claimFence.wrappedDek,
      claimFence.nonce,
    ).catch((cleanupError: unknown) => {
      operationalError('AssetCleanupFailed');
    });
    throw error;
  }
}

export type UploadAssetOptions = {
  /**
   * Test seam for a deterministic synchronous parser such as processPdf.
   * Production callers omit this option and always use the isolated worker.
   */
  parsePdf?: (input: Buffer) => Promise<ProcessedPdf>;
};

export async function uploadAsset(
  documentId: string,
  input: Buffer,
  createdBy: string | null = null,
  options: UploadAssetOptions = {},
): Promise<AssetSummary> {
  const parsePdf =
    options.parsePdf ??
    ((pdf: Buffer) =>
      parsePdfIsolated(pdf, {
        maxBytes: PDF_MAX_BYTES,
        maxPages: PDF_MAX_PAGES,
        parseBudgetMs: PDF_PARSE_BUDGET_MS,
      }));
  // The sniff decides the pipeline; the request Content-Type is never
  // consulted. A PDF bypasses sharp entirely, and everything else keeps the
  // existing image path with all of its limits unchanged.
  const processed = looksLikePdf(input)
    ? await parsePdf(input)
    : await processImage(input);
  return storeProcessedAsset(documentId, processed, {createdBy});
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
          operationalError('StorageCleanupFailed');
        }),
    ),
  );
}

/** Fail closed at startup if storage cannot be constructed. */
export async function assertStorageConfigured(): Promise<void> {
  await getStorageProvider().ensureBucket?.();
}
