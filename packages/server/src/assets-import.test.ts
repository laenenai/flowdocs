import sharp from 'sharp';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {processImage, storeProcessedAsset} from './assets.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '33333333-3333-4333-8333-333333333333';

const mocks = vi.hoisted(() => ({
  inserted: [] as Record<string, any>[],
  objects: [] as string[],
  summary: {
    id: '33333333-3333-4333-8333-333333333333',
    documentId: '11111111-1111-4111-8111-111111111111',
    mimeType: 'image/png',
    byteSize: 128,
    width: 8,
    height: 5,
    sha256: 'a'.repeat(64),
    createdAt: '2026-01-01T00:00:00.000Z',
    variants: [],
  },
}));

vi.mock('./assets-db.js', () => ({
  assetSummaryWithVariants: (
    asset: Record<string, any>,
    variants: Record<string, any>[],
  ) => ({...asset, variants: [...variants]}),
  insertAsset: vi.fn(async (record: Record<string, any>) => {
    mocks.inserted.push(record);
    return {...mocks.summary, id: record.id};
  }),
  insertAssetVariant: vi.fn(),
  getAsset: vi.fn(),
  getAssetVariant: vi.fn(),
  listAssetVariants: vi.fn(),
  softDeleteAsset: vi.fn(),
  hardDeleteAsset: vi.fn(),
}));

vi.mock('./storage.js', () => ({
  getStorageProvider: () => ({
    async put(key: string): Promise<void> {
      mocks.objects.push(key);
    },
    async delete(): Promise<void> {},
    async get(): Promise<Buffer> {
      throw new Error('Unexpected storage read');
    },
  }),
}));

vi.mock('./crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./crypto.js')>();
  return {
    ...actual,
    getKeyProvider: () => ({
      async wrapKey() {
        return {wrapped: 'wrapped-dek', keyVersion: 1, provider: 'local'};
      },
    }),
    unwrapKeyWithProvider: vi.fn(),
  };
});

vi.mock('./assets-variants.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./assets-variants.js')>();
  return {...actual, generateAssetVariants: vi.fn(async () => [])};
});

async function makePng(): Promise<Buffer> {
  return sharp({
    create: {
      width: 8,
      height: 5,
      channels: 3,
      background: {b: 1, g: 2, r: 3},
    },
  })
    .png()
    .toBuffer();
}

beforeEach(() => {
  mocks.inserted.length = 0;
  mocks.objects.length = 0;
});

describe('storeProcessedAsset', () => {
  it('stores a processed image under a caller-supplied asset id', async () => {
    const processed = await processImage(await makePng());
    const summary = await storeProcessedAsset(DOCUMENT_ID, processed, {
      assetId: ASSET_ID,
      createdBy: 'user_1',
    });

    expect(summary.id).toBe(ASSET_ID);
    expect(summary.mimeType).toBe('image/png');
    expect(mocks.inserted).toHaveLength(1);
    expect(mocks.inserted[0]).toMatchObject({
      id: ASSET_ID,
      documentId: DOCUMENT_ID,
      createdBy: 'user_1',
    });
    expect(mocks.objects).toEqual([
      `documents/${DOCUMENT_ID}/assets/${ASSET_ID}/full`,
    ]);
    expect(summary).toEqual({...mocks.summary, id: ASSET_ID});
  });

  it('rejects a non-UUID preassigned id', async () => {
    const processed = await processImage(await makePng());
    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: 'nope'}),
    ).rejects.toThrow(/asset id/i);

    expect(mocks.inserted).toHaveLength(0);
    expect(mocks.objects).toHaveLength(0);
  });
});
