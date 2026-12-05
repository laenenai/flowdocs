import sharp from 'sharp';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
  AssetIdConflictError,
  processImage,
  storeProcessedAsset,
} from './assets.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';
const ASSET_ID = '33333333-3333-4333-8333-333333333333';

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  claimed: [] as Record<string, any>[],
  objects: [] as string[],
  deleted: [] as string[],
  released: [] as string[],
  releaseOwned: true,
  taken: false,
  claimError: null as Error | null,
  putError: null as Error | null,
  variantError: null as Error | null,
  activateError: null as Error | null,
  variants: [] as Record<string, any>[],
  variantClaims: [] as Record<string, any>[],
  variantClaimLost: false,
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
  claimAsset: vi.fn(async (record: Record<string, any>) => {
    mocks.events.push('claim');
    if (mocks.claimError !== null) {
      throw mocks.claimError;
    }
    if (mocks.taken) {
      return null;
    }
    mocks.claimed.push(record);
    return {
      ...mocks.summary,
      id: record.id,
      storageKey: record.storageKey,
      encryption: 'app-aes-gcm-v1',
      wrappedDek: record.wrappedDek,
      keyVersion: record.keyVersion,
      provider: record.provider,
      nonce: record.nonce,
      tag: record.tag,
      createdBy: record.createdBy,
      variants: [],
    };
  }),
  activateAsset: vi.fn(
    async (
      assetId: string,
      _documentId: string,
      _wrappedDek: string,
      _nonce: Buffer,
    ) => {
      mocks.events.push('activate');
      if (mocks.activateError !== null) {
        throw mocks.activateError;
      }
      return {
        ...mocks.summary,
        id: assetId,
        storageKey: `documents/doc/assets/${assetId}/attempt/full`,
        encryption: 'app-aes-gcm-v1',
        wrappedDek: 'wrapped-dek',
        keyVersion: 1,
        provider: 'local',
        nonce: Buffer.alloc(12),
        tag: Buffer.alloc(16),
        createdBy: null,
        variants: [],
      };
    },
  ),
  releaseAssetClaim: vi.fn(
    async (
      assetId: string,
      _documentId: string,
      _wrappedDek: string,
      _nonce: Buffer,
    ) => {
      mocks.events.push('release');
      if (!mocks.releaseOwned) {
        return false;
      }
      mocks.released.push(assetId);
      return true;
    },
  ),
  assetSummaryWithVariants: (
    asset: Record<string, any>,
    variants: Record<string, any>[],
  ) => ({...asset, variants: [...variants]}),
  insertAssetVariant: vi.fn(
    async (
      record: Record<string, any>,
      claim: Record<string, any>,
    ) => {
      mocks.events.push(`variant:${record.variant}`);
      mocks.variantClaims.push(claim);
      if (mocks.variantClaimLost) {
        return null;
      }
      if (mocks.variantError !== null) {
        throw mocks.variantError;
      }
      return {name: record.variant};
    },
  ),
  getAsset: vi.fn(),
  getAssetVariant: vi.fn(),
  listAssetVariants: vi.fn(),
  softDeleteAsset: vi.fn(),
  hardDeleteAsset: vi.fn(async (assetId: string) => {
    mocks.events.push('hardDelete');
    mocks.released.push(assetId);
  }),
}));

vi.mock('./storage.js', () => ({
  getStorageProvider: () => ({
    async put(key: string): Promise<void> {
      mocks.events.push(`put:${key}`);
      if (mocks.putError !== null) {
        throw mocks.putError;
      }
      mocks.objects.push(key);
    },
    async delete(key: string): Promise<void> {
      mocks.events.push(`delete:${key}`);
      mocks.deleted.push(key);
    },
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
  return {
    ...actual,
    generateAssetVariants: vi.fn(async () => mocks.variants),
  };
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

async function makeProcessed() {
  return processImage(await makePng());
}

function makeVariant(): Record<string, any> {
  return {
    name: 'thumb',
    data: Buffer.from('variant-bytes'),
    mimeType: 'image/png',
    width: 8,
    height: 5,
    sha256: 'b'.repeat(64),
  };
}

beforeEach(() => {
  mocks.events.length = 0;
  mocks.claimed.length = 0;
  mocks.objects.length = 0;
  mocks.deleted.length = 0;
  mocks.released.length = 0;
  mocks.releaseOwned = true;
  mocks.taken = false;
  mocks.claimError = null;
  mocks.putError = null;
  mocks.variantError = null;
  mocks.activateError = null;
  mocks.variants.length = 0;
  mocks.variantClaims.length = 0;
  mocks.variantClaimLost = false;
});

describe('storeProcessedAsset', () => {
  it('claims the id before writing and stores the processed image', async () => {
    const processed = await makeProcessed();
    const summary = await storeProcessedAsset(DOCUMENT_ID, processed, {
      assetId: ASSET_ID,
      createdBy: 'user_1',
    });

    expect(summary.id).toBe(ASSET_ID);
    expect(summary.mimeType).toBe('image/png');
    expect(mocks.claimed).toHaveLength(1);
    expect(mocks.claimed[0]).toMatchObject({
      id: ASSET_ID,
      documentId: DOCUMENT_ID,
      createdBy: 'user_1',
    });
    expect(mocks.objects).toHaveLength(1);
    const fullKey = mocks.objects[0]!;
    expect(fullKey).toMatch(
      new RegExp(
        `^documents/${DOCUMENT_ID}/assets/${ASSET_ID}/[0-9a-f-]{36}/full$`,
      ),
    );
    // The unique key is claimed before the first storage write, so a losing
    // concurrent caller can never overwrite another asset's ciphertext.
    expect(mocks.events[0]).toBe('claim');
    expect(mocks.events.indexOf('claim')).toBeLessThan(
      mocks.events.indexOf(`put:${fullKey}`),
    );
    expect(mocks.events.at(-1)).toBe('activate');
    expect(summary).toEqual({
      ...mocks.summary,
      id: ASSET_ID,
      variants: [
        {
          name: 'full',
          mimeType: mocks.summary.mimeType,
          byteSize: mocks.summary.byteSize,
          width: mocks.summary.width,
          height: mocks.summary.height,
          sha256: mocks.summary.sha256,
        },
      ],
    });
    // Only the public summary crosses the API boundary; internal key material
    // from the claimed record must not leak.
    expect(summary).not.toHaveProperty('storageKey');
    expect(summary).not.toHaveProperty('wrappedDek');
    expect(summary).not.toHaveProperty('nonce');
    expect(summary).not.toHaveProperty('tag');
  });

  it('rejects a non-UUID preassigned id before claiming', async () => {
    const processed = await makeProcessed();
    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: 'nope'}),
    ).rejects.toThrow(/asset id/i);

    expect(mocks.claimed).toHaveLength(0);
    expect(mocks.objects).toHaveLength(0);
    expect(mocks.events).not.toContain('claim');
  });

  it('rejects an id that already belongs to any document before writing', async () => {
    mocks.taken = true;
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toBeInstanceOf(AssetIdConflictError);

    expect(mocks.events).toEqual(['claim']);
    expect(mocks.objects).toHaveLength(0);
    expect(mocks.deleted).toHaveLength(0);
    expect(mocks.released).toHaveLength(0);
  });

  it('rejects a cross-document id collision without touching the owner', async () => {
    // The id is a global primary key; a different document already owns it.
    mocks.taken = true;
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(OTHER_DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toThrow(/already exists/i);

    expect(mocks.events).toEqual(['claim']);
    expect(mocks.objects).toHaveLength(0);
    expect(mocks.deleted).toHaveLength(0);
    expect(mocks.released).toHaveLength(0);
  });

  it('cleans up its own claim and objects when a storage write fails', async () => {
    mocks.putError = new Error('storage failed');
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toThrow(/storage failed/);

    expect(mocks.deleted).toHaveLength(1);
    expect(mocks.deleted[0]).toContain(`/assets/${ASSET_ID}/`);
    expect(mocks.deleted[0]!.endsWith('/full')).toBe(true);
    expect(mocks.released).toEqual([ASSET_ID]);
    expect(mocks.events).not.toContain('hardDelete');
  });

  it('rolls back its row and objects when a variant insert fails', async () => {
    mocks.variants.push(makeVariant());
    mocks.variantError = new Error('variant failed');
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toThrow(/variant failed/);

    expect(mocks.objects).toHaveLength(2);
    expect(mocks.objects.some((key) => key.endsWith('/full'))).toBe(true);
    expect(mocks.objects.some((key) => key.endsWith('/thumb'))).toBe(true);
    expect(mocks.deleted).toEqual(mocks.objects);
    expect(mocks.released).toEqual([ASSET_ID]);
  });

  it('stops when a variant insert loses the claim fence', async () => {
    mocks.variants.push(makeVariant());
    mocks.variantClaimLost = true;
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toThrow(/claim is no longer active/);

    // The variant row was refused (it would have attached to a replacement),
    // so only this attempt's objects and claim are cleaned up.
    expect(mocks.variantClaims[0]).toMatchObject({
      documentId: DOCUMENT_ID,
      wrappedDek: 'wrapped-dek',
    });
    expect(mocks.deleted).toEqual(mocks.objects);
    expect(mocks.released).toEqual([ASSET_ID]);
    expect(mocks.events).not.toContain('activate');
  });

  it('rolls back when activation fails', async () => {
    mocks.activateError = new Error('activation failed');
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toThrow(/activation failed/);

    expect(mocks.deleted).toEqual(mocks.objects);
    expect(mocks.released).toEqual([ASSET_ID]);
  });

  it('does not delete a replacement row after its own claim was cascaded away', async () => {
    // The document was deleted mid-upload, cascading the claim, and another
    // caller reused the id. The fenced release reports that this caller no
    // longer owns the row, so no replacement is harmed.
    mocks.releaseOwned = false;
    mocks.activateError = new Error('Asset claim is no longer active');
    const processed = await makeProcessed();

    await expect(
      storeProcessedAsset(DOCUMENT_ID, processed, {assetId: ASSET_ID}),
    ).rejects.toThrow(/no longer active/);

    // Only this attempt's document-scoped objects are removed.
    expect(mocks.deleted).toEqual(mocks.objects);
    expect(mocks.released).toHaveLength(0);
    expect(mocks.events).toContain('release');
    expect(mocks.events).not.toContain('hardDelete');
  });
});
