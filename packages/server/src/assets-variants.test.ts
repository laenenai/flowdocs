import {randomBytes} from 'node:crypto';

import sharp from 'sharp';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  AssetNotFoundError,
  deleteAsset,
  processImage,
  readAsset,
  uploadAsset,
} from './assets.js';
import {
  assetDekWrapContext,
  assetEncryptionContext,
  decryptAsset,
  encryptAsset,
  legacyAssetDekWrapContext,
  legacyAssetEncryptionContext,
  parseAssetEnvelope,
} from './assets-crypto.js';
import {getKeyProvider, unwrapKeyWithProvider} from './crypto.js';
import {
  generateAssetVariants,
  VARIANT_LONG_EDGES,
} from './assets-variants.js';

const mocks = vi.hoisted(() => {
  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'dev';
  process.env.ENCRYPTION_PROVIDER = 'local';
  process.env.ENCRYPTION_DEV_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.STORAGE_PROVIDER = 'local';

  return {
    assets: new Map<string, Record<string, any>>(),
    failVariantInsert: false,
    hardDeleted: [] as string[],
    released: [] as string[],
    objects: new Map<string, Buffer>(),
    variants: new Map<string, Record<string, any>>(),
  };
});

const VARIANT_ORDER: Record<string, number> = {
  thumb: 0,
  medium: 1,
  full: 2,
};

vi.mock('./storage.js', () => ({
  getStorageProvider: () => ({
    async put(key: string, body: Buffer): Promise<void> {
      mocks.objects.set(key, Buffer.from(body));
    },
    async get(key: string): Promise<Buffer> {
      const body = mocks.objects.get(key);
      if (body === undefined) {
        throw new Error(`Missing object ${key}`);
      }
      return Buffer.from(body);
    },
    async delete(key: string): Promise<void> {
      mocks.objects.delete(key);
    },
  }),
}));

vi.mock('./assets-db.js', () => {
  function fullVariant(asset: Record<string, any>) {
    return {
      name: 'full',
      mimeType: asset.mimeType,
      byteSize: asset.byteSize,
      width: asset.width,
      height: asset.height,
      sha256: asset.sha256,
    };
  }

  function variantSummary(row: Record<string, any>) {
    return {
      name: row.variant,
      mimeType: row.mimeType,
      byteSize: row.byteSize,
      width: row.width,
      height: row.height,
      sha256: row.sha256,
    };
  }

  function attach(
    asset: Record<string, any>,
    variants: Record<string, any>[],
  ) {
    return {
      ...asset,
      variants: [fullVariant(asset), ...variants.map(variantSummary)].sort(
        (left, right) =>
          (VARIANT_ORDER[left.name] ?? 99) -
          (VARIANT_ORDER[right.name] ?? 99),
      ),
    };
  }

  function summary(record: Record<string, any>) {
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

  return {
    assetSummaryWithVariants: (
      asset: Record<string, any>,
      variants: Record<string, any>[],
    ) => attach(asset, variants),
    async claimAsset(record: Record<string, any>) {
      if (mocks.assets.has(record.id)) {
        return null;
      }
      const stored = {
        ...record,
        createdAt: '2026-01-01T00:00:00.000Z',
        wrappedDek: record.wrappedDek,
        deletedAt: true,
      };
      mocks.assets.set(record.id, stored);
      return {...summary(stored), variants: []};
    },
    async activateAsset(
      assetId: string,
      documentId: string,
      _wrappedDek: string,
      _nonce: Buffer,
    ) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt !== true
      ) {
        throw new Error('Asset claim is no longer active');
      }
      stored.deletedAt = false;
      return {...summary(stored), variants: []};
    },
    async releaseAssetClaim(
      assetId: string,
      documentId: string,
      _wrappedDek: string,
      _nonce: Buffer,
    ) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt !== true
      ) {
        return false;
      }
      mocks.assets.delete(assetId);
      for (const key of [...mocks.variants.keys()]) {
        if (key.startsWith(`${assetId}:`)) {
          mocks.variants.delete(key);
        }
      }
      mocks.released.push(assetId);
      return true;
    },
    async insertAssetVariant(
      record: Record<string, any>,
      claim: Record<string, any>,
    ) {
      const asset = mocks.assets.get(record.assetId);
      if (
        asset === undefined ||
        asset.documentId !== claim.documentId ||
        asset.deletedAt !== true ||
        asset.wrappedDek !== claim.wrappedDek
      ) {
        return null;
      }
      if (mocks.failVariantInsert) {
        throw new Error('variant insert failed');
      }
      const stored = {
        ...record,
        createdAt: '2026-01-01T00:00:00.000Z',
        documentId: asset?.documentId,
      };
      mocks.variants.set(`${record.assetId}:${record.variant}`, stored);
      return variantSummary(stored);
    },
    async getAsset(documentId: string, assetId: string) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt === true
      ) {
        return null;
      }
      return {...summary(stored), ...stored, variants: []};
    },
    async getAssetVariant(
      documentId: string,
      assetId: string,
      variant: string,
    ) {
      const stored = mocks.variants.get(`${assetId}:${variant}`);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        mocks.assets.get(assetId)?.deletedAt === true
      ) {
        return null;
      }
      return {...stored};
    },
    async listAssetVariants(documentId: string, assetId?: string) {
      return [...mocks.variants.values()].filter(
        (variant) =>
          variant.documentId === documentId &&
          (assetId === undefined || variant.assetId === assetId),
      );
    },
    async listAssets(documentId: string) {
      return [...mocks.assets.values()]
        .filter(
          (asset) =>
            asset.documentId === documentId && asset.deletedAt !== true,
        )
        .map((asset) =>
          attach(
            summary(asset),
            [...mocks.variants.values()].filter(
              (variant) => variant.assetId === asset.id,
            ),
          ),
        );
    },
    async softDeleteAsset(documentId: string, assetId: string) {
      const stored = mocks.assets.get(assetId);
      if (
        stored === undefined ||
        stored.documentId !== documentId ||
        stored.deletedAt === true
      ) {
        return null;
      }
      const variants = [...mocks.variants.values()].filter(
        (variant) => variant.assetId === assetId,
      );
      for (const variant of variants) {
        mocks.variants.delete(`${assetId}:${variant.variant}`);
      }
      stored.deletedAt = true;
      stored.wrappedDek = null;
      return {
        storageKeys: [
          stored.storageKey,
          ...variants.map((variant) => variant.storageKey),
        ],
      };
    },
    async hardDeleteAsset(assetId: string) {
      mocks.hardDeleted.push(assetId);
      mocks.assets.delete(assetId);
      for (const key of [...mocks.variants.keys()]) {
        if (key.startsWith(`${assetId}:`)) {
          mocks.variants.delete(key);
        }
      }
    },
  };
});

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';

async function makeImage(
  width: number,
  height: number,
  format: 'jpeg' | 'png' | 'webp' = 'png',
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: {b: 30, g: 80, r: 200},
    },
  })
    .toFormat(format)
    .toBuffer();
}

beforeEach(() => {
  mocks.assets.clear();
  mocks.variants.clear();
  mocks.objects.clear();
  mocks.hardDeleted.length = 0;
  mocks.released.length = 0;
  mocks.failVariantInsert = false;
});

describe('responsive variant generation', () => {
  it('uses the documented 320 px and 960 px long edges', async () => {
    const source = await processImage(await makeImage(2000, 1000));
    const variants = await generateAssetVariants(source);

    expect(VARIANT_LONG_EDGES).toEqual({thumb: 320, medium: 960});
    expect(variants.map((variant) => variant.name)).toEqual([
      'thumb',
      'medium',
    ]);
    expect(variants[0]).toMatchObject({
      height: 160,
      mimeType: 'image/png',
      width: 320,
    });
    expect(variants[1]).toMatchObject({
      height: 480,
      mimeType: 'image/png',
      width: 960,
    });
    expect(variants[0]?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('skips variants when the source is not larger than the target', async () => {
    const mediumOnlySource = await processImage(await makeImage(400, 200, 'webp'));
    const mediumOnly = await generateAssetVariants(mediumOnlySource);
    expect(mediumOnly.map((variant) => variant.name)).toEqual(['thumb']);
    expect(mediumOnly[0]).toMatchObject({height: 160, width: 320});

    const noVariantsSource = await processImage(await makeImage(320, 200, 'jpeg'));
    await expect(generateAssetVariants(noVariantsSource)).resolves.toEqual([]);
  });

  it('keeps GIF and AVIF full-only', async () => {
    for (const mimeType of ['image/gif', 'image/avif'] as const) {
      await expect(
        generateAssetVariants({
          data: Buffer.from('unsupported-source'),
          mimeType,
          width: 4000,
          height: 3000,
        }),
      ).resolves.toEqual([]);
    }
  });
});

describe('encrypted variant upload and read', () => {
  it('returns all variants and serves the requested bytes', async () => {
    const input = await makeImage(2000, 1000);
    const asset = await uploadAsset(DOCUMENT_ID, input);

    expect(asset.variants.map((variant) => variant.name)).toEqual([
      'thumb',
      'medium',
      'full',
    ]);
    expect(asset.variants.map((variant) => [variant.width, variant.height])).toEqual([
      [320, 160],
      [960, 480],
      [2000, 1000],
    ]);

    const prefix = `documents/${DOCUMENT_ID}/assets/${asset.id}`;
    const keys = [...mocks.objects.keys()].sort();
    expect(keys).toHaveLength(3);
    for (const variant of ['full', 'medium', 'thumb']) {
      expect(
        keys.some(
          (key) => key.startsWith(`${prefix}/`) && key.endsWith(`/${variant}`),
        ),
      ).toBe(true);
    }

    const thumb = await readAsset(DOCUMENT_ID, asset.id, 'thumb');
    const medium = await readAsset(DOCUMENT_ID, asset.id, 'medium');
    const full = await readAsset(DOCUMENT_ID, asset.id);

    expect((await sharp(thumb.bytes).metadata()).width).toBe(320);
    expect((await sharp(thumb.bytes).metadata()).height).toBe(160);
    expect((await sharp(medium.bytes).metadata()).width).toBe(960);
    expect((await sharp(medium.bytes).metadata()).height).toBe(480);
    expect((await sharp(full.bytes).metadata()).width).toBe(2000);
    expect(full.bytes.length).toBe(asset.byteSize);
    expect(thumb.bytes.equals(full.bytes)).toBe(false);
    expect(medium.bytes.equals(full.bytes)).toBe(false);
    expect(thumb.asset.variants.map((variant) => variant.name)).toEqual([
      'thumb',
      'medium',
      'full',
    ]);
  });

  it('isolates AAD and wrapped DEKs per variant', async () => {
    const asset = await uploadAsset(DOCUMENT_ID, await makeImage(2000, 1000));
    const fullStored = mocks.assets.get(asset.id)!;
    const thumbStored = mocks.variants.get(`${asset.id}:thumb`)!;
    const mediumStored = mocks.variants.get(`${asset.id}:medium`)!;

    expect(
      new Set([
        fullStored.wrappedDek,
        thumbStored.wrappedDek,
        mediumStored.wrappedDek,
      ]).size,
    ).toBe(3);

    const thumbEnvelope = mocks.objects.get(thumbStored.storageKey)!;
    const thumbDek = await unwrapKeyWithProvider(
      {
        wrapped: thumbStored.wrappedDek,
        keyVersion: thumbStored.keyVersion,
        provider: thumbStored.provider,
      },
      assetDekWrapContext(asset.id, 'thumb'),
    );

    expect(() =>
      decryptAsset(
        thumbEnvelope,
        thumbDek,
        assetEncryptionContext(
          asset.id,
          DOCUMENT_ID,
          thumbStored.mimeType,
          thumbStored.byteSize,
          'full',
        ),
      ),
    ).toThrow();
    await expect(
      unwrapKeyWithProvider(
        {
          wrapped: thumbStored.wrappedDek,
          keyVersion: thumbStored.keyVersion,
          provider: thumbStored.provider,
        },
        assetDekWrapContext(asset.id, 'full'),
      ),
    ).rejects.toThrow();
    expect(() =>
      decryptAsset(
        thumbEnvelope,
        thumbDek,
        assetEncryptionContext(
          asset.id,
          DOCUMENT_ID,
          thumbStored.mimeType,
          thumbStored.byteSize,
          'medium',
        ),
      ),
    ).toThrow();
  });

  it('never serves an asset or variant across documents', async () => {
    const asset = await uploadAsset(DOCUMENT_ID, await makeImage(2000, 1000));

    await expect(
      readAsset(OTHER_DOCUMENT_ID, asset.id, 'thumb'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
    await expect(
      readAsset(OTHER_DOCUMENT_ID, asset.id, 'full'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
  });

  it('reads a legacy full object but never falls back for thumb/medium', async () => {
    const assetId = '55555555-5555-4555-8555-555555555555';
    const processed = await processImage(await makeImage(300, 200));
    const storageKey = `documents/${DOCUMENT_ID}/assets/${assetId}`;
    const dek = randomBytes(32);
    const wrapped = await getKeyProvider().wrapKey(
      dek,
      legacyAssetDekWrapContext(assetId),
    );
    const envelope = encryptAsset(
      dek,
      processed.data,
      legacyAssetEncryptionContext(
        assetId,
        DOCUMENT_ID,
        processed.mimeType,
        processed.data.length,
      ),
    );
    const parsed = parseAssetEnvelope(envelope);
    const metadata = {
      assetId,
      byteSize: processed.data.length,
      createdAt: '2026-01-01T00:00:00.000Z',
      documentId: DOCUMENT_ID,
      encryption: 'app-aes-gcm-v1',
      height: processed.height,
      keyVersion: wrapped.keyVersion,
      mimeType: processed.mimeType,
      nonce: parsed.nonce,
      provider: wrapped.provider,
      sha256: processed.sha256,
      storageKey,
      tag: parsed.tag,
      width: processed.width,
      wrappedDek: wrapped.wrapped,
    };

    mocks.objects.set(storageKey, envelope);
    mocks.assets.set(assetId, {
      ...metadata,
      createdBy: null,
      id: assetId,
    });
    for (const variant of ['thumb', 'medium'] as const) {
      mocks.variants.set(`${assetId}:${variant}`, {
        ...metadata,
        variant,
      });
    }

    const full = await readAsset(DOCUMENT_ID, assetId);
    expect(full.bytes.equals(processed.data)).toBe(true);
    expect(full.mimeType).toBe(processed.mimeType);
    expect(full.byteSize).toBe(processed.data.length);

    await expect(
      readAsset(DOCUMENT_ID, assetId, 'thumb'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
    await expect(
      readAsset(DOCUMENT_ID, assetId, 'medium'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
  });

  it('returns 404 for a variant that was skipped', async () => {
    const asset = await uploadAsset(DOCUMENT_ID, await makeImage(300, 200));

    expect(asset.variants.map((variant) => variant.name)).toEqual(['full']);
    await expect(
      readAsset(DOCUMENT_ID, asset.id, 'thumb'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
    await expect(
      readAsset(DOCUMENT_ID, asset.id, 'medium'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
  });

  it('cleans up every object and the logical row when a variant insert fails', async () => {
    mocks.failVariantInsert = true;

    await expect(
      uploadAsset(DOCUMENT_ID, await makeImage(2000, 1000)),
    ).rejects.toThrow('variant insert failed');

    expect(mocks.objects.size).toBe(0);
    expect(mocks.assets.size).toBe(0);
    expect(mocks.variants.size).toBe(0);
    expect(mocks.released).toHaveLength(1);
  });

  it('crypto-shreds variant rows before object cleanup on delete', async () => {
    const asset = await uploadAsset(DOCUMENT_ID, await makeImage(2000, 1000));
    await deleteAsset(DOCUMENT_ID, asset.id);

    expect(mocks.objects.size).toBe(0);
    expect(mocks.variants.size).toBe(0);
    expect(mocks.assets.get(asset.id)?.wrappedDek).toBeNull();
    await expect(
      readAsset(DOCUMENT_ID, asset.id, 'full'),
    ).rejects.toBeInstanceOf(AssetNotFoundError);
  });
});
