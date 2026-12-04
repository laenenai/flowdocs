import type {AssetVariantName} from './assets-types.js';
import {decryptWithKey, encryptWithKey} from './crypto.js';

/** Scheme marker stored in document_assets.encryption. */
export const ASSET_ENCRYPTION_SCHEME = 'app-aes-gcm-v1';
export const ASSET_MAGIC = Buffer.from('LCEIMG1', 'ascii');
export const ASSET_FORMAT_VERSION = 1;
export const ASSET_SCHEMA_VERSION = 1;
export const ASSET_NONCE_BYTES = 12;
export const ASSET_TAG_BYTES = 16;

const HEADER_BYTES =
  ASSET_MAGIC.length + 1 + ASSET_NONCE_BYTES + ASSET_TAG_BYTES;
const DEK_BYTES = 32;

export type AssetEnvelope = {
  version: number;
  nonce: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
};

/**
 * AAD binds ciphertext to one asset, document, variant, and exact encoded
 * representation. NUL separators keep the fields unambiguous. Including the
 * variant name makes thumb/medium/full ciphertexts non-interchangeable.
 */
export function assetEncryptionContext(
  assetId: string,
  documentId: string,
  mimeType: string,
  byteSize: number,
  variant: AssetVariantName = 'full',
  schemaVersion = ASSET_SCHEMA_VERSION,
): Buffer {
  return Buffer.from(
    [
      'lexical-asset',
      assetId,
      documentId,
      mimeType,
      String(byteSize),
      String(schemaVersion),
      variant,
    ].join('\u0000'),
    'utf8',
  );
}

/** Key-provider context for one variant's DEK. Never reuse across variants. */
export function assetDekWrapContext(
  assetId: string,
  variant: AssetVariantName = 'full',
): string {
  return `asset-dek:v1:${assetId}:${variant}`;
}

/**
 * Pre-variant full-image AAD. Used only to read assets written before variant
 * support existed; new writes always use the variant-aware context above.
 */
export function legacyAssetEncryptionContext(
  assetId: string,
  documentId: string,
  mimeType: string,
  byteSize: number,
  schemaVersion = ASSET_SCHEMA_VERSION,
): Buffer {
  return Buffer.from(
    [
      'lexical-asset',
      assetId,
      documentId,
      mimeType,
      String(byteSize),
      String(schemaVersion),
    ].join('\u0000'),
    'utf8',
  );
}

/** Pre-variant full-image DEK wrap context. Read-only compatibility path. */
export function legacyAssetDekWrapContext(assetId: string): string {
  return `asset-dek:v1:${assetId}`;
}

/** Parse and validate the single-shot envelope header. */
export function parseAssetEnvelope(envelope: Buffer): AssetEnvelope {
  if (!Buffer.isBuffer(envelope) || envelope.length <= HEADER_BYTES) {
    throw new Error('Invalid asset envelope length');
  }
  if (!envelope.subarray(0, ASSET_MAGIC.length).equals(ASSET_MAGIC)) {
    throw new Error('Invalid asset envelope magic');
  }
  const version = envelope[ASSET_MAGIC.length]!;
  if (version !== ASSET_FORMAT_VERSION) {
    throw new Error(`Unsupported asset envelope version: ${version}`);
  }
  let offset = ASSET_MAGIC.length + 1;
  const nonce = envelope.subarray(offset, offset + ASSET_NONCE_BYTES);
  offset += ASSET_NONCE_BYTES;
  const tag = envelope.subarray(offset, offset + ASSET_TAG_BYTES);
  offset += ASSET_TAG_BYTES;
  return {
    version,
    nonce,
    tag,
    ciphertext: envelope.subarray(offset),
  };
}

export function encryptAsset(
  dek: Buffer,
  plaintext: Buffer,
  context: Buffer,
): Buffer {
  if (!Buffer.isBuffer(dek) || dek.length !== DEK_BYTES) {
    throw new Error('Asset DEK must be exactly 32 bytes');
  }
  if (!Buffer.isBuffer(plaintext) || plaintext.length === 0) {
    throw new Error('Asset plaintext must not be empty');
  }
  const blob = encryptWithKey(dek, plaintext, context);
  return Buffer.concat([
    ASSET_MAGIC,
    Buffer.from([ASSET_FORMAT_VERSION]),
    blob.nonce,
    blob.tag,
    blob.ciphertext,
  ]);
}

/** Verify magic/version/length, then AES-256-GCM with AAD. Fails closed. */
export function decryptAsset(
  envelope: Buffer,
  dek: Buffer,
  context: Buffer,
): Buffer {
  if (!Buffer.isBuffer(dek) || dek.length !== DEK_BYTES) {
    throw new Error('Asset DEK must be exactly 32 bytes');
  }
  const parsed = parseAssetEnvelope(envelope);
  return decryptWithKey(
    dek,
    {
      ciphertext: parsed.ciphertext,
      nonce: parsed.nonce,
      tag: parsed.tag,
    },
    context,
  );
}
