import {createHash} from 'node:crypto';

import sharp, {type Sharp} from 'sharp';

import type {
  AssetMimeType,
  StoredAssetVariantName,
} from './assets-types.js';

/** Long edge used for each responsive rendition. */
export const VARIANT_LONG_EDGES: Record<StoredAssetVariantName, number> = {
  thumb: 320,
  medium: 960,
};

/** Formats that safely support re-encoded responsive renditions. */
const RESPONSIVE_MIME_TYPES = new Set<AssetMimeType>([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export type VariantSource = {
  data: Buffer;
  mimeType: AssetMimeType;
  width: number;
  height: number;
};

export type GeneratedAssetVariant = {
  name: StoredAssetVariantName;
  data: Buffer;
  mimeType: AssetMimeType;
  width: number;
  height: number;
  sha256: string;
};

export function applyAssetOutputFormat(
  pipeline: Sharp,
  mimeType: AssetMimeType,
): Sharp {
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
    case 'application/pdf':
      // PDFs are full-only and never re-encoded; the responsive pipeline
      // filters them out before any sharp call reaches this function.
      return pipeline;
  }
}

export function assetOutputMatchesMime(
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
    case 'application/pdf':
      return false;
  }
}

/**
 * Derive encrypted-at-rest thumb/medium objects from the already processed
 * full image. GIF and AVIF stay full-only to avoid animation/CPU surprises.
 * Skipped renditions never upscale and never duplicate the full dimensions.
 */
export async function generateAssetVariants(
  source: VariantSource,
): Promise<GeneratedAssetVariant[]> {
  if (!RESPONSIVE_MIME_TYPES.has(source.mimeType)) {
    return [];
  }

  const longEdge = Math.max(source.width, source.height);
  const variants: GeneratedAssetVariant[] = [];

  for (const name of ['thumb', 'medium'] as const) {
    const target = VARIANT_LONG_EDGES[name];
    if (longEdge <= target) {
      continue;
    }

    const {data, info} = await applyAssetOutputFormat(
      sharp(source.data, {failOn: 'error'}).resize({
        width: target,
        height: target,
        fit: 'inside',
        withoutEnlargement: true,
      }),
      source.mimeType,
    ).toBuffer({resolveWithObject: true});

    if (!assetOutputMatchesMime(info.format, source.mimeType)) {
      throw new Error(`Variant output format did not match ${source.mimeType}`);
    }
    if (info.width <= 0 || info.height <= 0 || data.length === 0) {
      throw new Error('Variant output is empty or has invalid dimensions');
    }
    if (info.width === source.width && info.height === source.height) {
      continue;
    }

    const bytes = Buffer.from(data);
    variants.push({
      name,
      data: bytes,
      mimeType: source.mimeType,
      width: info.width,
      height: info.height,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }

  return variants;
}
