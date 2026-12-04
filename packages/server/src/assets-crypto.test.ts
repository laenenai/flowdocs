import {describe, expect, it} from 'vitest';

import {
  ASSET_FORMAT_VERSION,
  ASSET_MAGIC,
  ASSET_NONCE_BYTES,
  ASSET_TAG_BYTES,
  assetEncryptionContext,
  decryptAsset,
  encryptAsset,
  parseAssetEnvelope,
} from './assets-crypto.js';

const ASSET_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ASSET_ID = '22222222-2222-4222-8222-222222222222';
const DOCUMENT_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_DOCUMENT_ID = '44444444-4444-4444-8444-444444444444';
const MIME = 'image/png';
const PLAINTEXT = Buffer.from('not really a png, but this is ciphertext in tests');
const DEK = Buffer.alloc(32, 0x42);

function context(
  assetId = ASSET_ID,
  documentId = DOCUMENT_ID,
  mime = MIME,
  byteSize = PLAINTEXT.length,
): Buffer {
  return assetEncryptionContext(assetId, documentId, mime, byteSize);
}

describe('asset single-shot encryption', () => {
  it('round-trips with the documented LCEIMG1 header', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    expect(envelope.subarray(0, ASSET_MAGIC.length).equals(ASSET_MAGIC)).toBe(
      true,
    );
    expect(envelope[ASSET_MAGIC.length]).toBe(ASSET_FORMAT_VERSION);

    const parsed = parseAssetEnvelope(envelope);
    expect(parsed.nonce).toHaveLength(ASSET_NONCE_BYTES);
    expect(parsed.tag).toHaveLength(ASSET_TAG_BYTES);
    expect(parsed.ciphertext.equals(PLAINTEXT)).toBe(false);
    expect(decryptAsset(envelope, DEK, context())).toEqual(PLAINTEXT);
  });

  it('uses a fresh nonce for every encryption', () => {
    const first = parseAssetEnvelope(encryptAsset(DEK, PLAINTEXT, context()));
    const second = parseAssetEnvelope(encryptAsset(DEK, PLAINTEXT, context()));
    expect(first.nonce.equals(second.nonce)).toBe(false);
  });

  it.each<[string, Parameters<typeof context>]>([
    ['asset id', [OTHER_ASSET_ID]],
    ['document id', [ASSET_ID, OTHER_DOCUMENT_ID]],
    ['MIME', [ASSET_ID, DOCUMENT_ID, 'image/jpeg']],
    ['byte size', [ASSET_ID, DOCUMENT_ID, MIME, PLAINTEXT.length + 1]],
  ])('rejects a wrong %s in the AAD', (_label, args) => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    expect(() => decryptAsset(envelope, DEK, context(...args))).toThrow();
  });

  it('rejects a tampered ciphertext', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    const tampered = Buffer.from(envelope);
    const offset = tampered.length - 1;
    tampered[offset] = (tampered[offset] ?? 0) ^ 0xff;
    expect(() => decryptAsset(tampered, DEK, context())).toThrow();
  });

  it('rejects a tampered tag', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    const tampered = Buffer.from(envelope);
    const offset = ASSET_MAGIC.length + 1 + ASSET_NONCE_BYTES;
    tampered[offset] = (tampered[offset] ?? 0) ^ 0xff;
    expect(() => decryptAsset(tampered, DEK, context())).toThrow();
  });

  it('rejects a tampered nonce', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    const tampered = Buffer.from(envelope);
    const offset = ASSET_MAGIC.length + 1;
    tampered[offset] = (tampered[offset] ?? 0) ^ 0xff;
    expect(() => decryptAsset(tampered, DEK, context())).toThrow();
  });

  it('rejects a wrong DEK', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    expect(() =>
      decryptAsset(envelope, Buffer.alloc(32, 0x43), context()),
    ).toThrow();
  });

  it('rejects bad magic', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    const tampered = Buffer.from(envelope);
    tampered[0] = 0x58;
    expect(() => parseAssetEnvelope(tampered)).toThrow(/magic/);
  });

  it('rejects an unsupported version', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    const tampered = Buffer.from(envelope);
    tampered[ASSET_MAGIC.length] = 2;
    expect(() => parseAssetEnvelope(tampered)).toThrow(/version/);
  });

  it('rejects truncated and empty envelopes', () => {
    const envelope = encryptAsset(DEK, PLAINTEXT, context());
    expect(() => parseAssetEnvelope(Buffer.alloc(0))).toThrow(/length/);
    expect(() => parseAssetEnvelope(envelope.subarray(0, 10))).toThrow(
      /length/,
    );
  });

  it('rejects empty plaintext and bad DEK lengths', () => {
    expect(() => encryptAsset(DEK, Buffer.alloc(0), context())).toThrow();
    expect(() => encryptAsset(Buffer.alloc(16), PLAINTEXT, context())).toThrow(
      /32 bytes/,
    );
  });
});
