import sharp from 'sharp';
import {describe, expect, it} from 'vitest';

import {
  AssetTooLargeError,
  processImage,
  UnsupportedImageError,
} from './assets.js';
import {generateAssetVariants} from './assets-variants.js';

async function makeImage(format: 'jpeg' | 'png'): Promise<Buffer> {
  return sharp({
    create: {
      width: 8,
      height: 5,
      channels: 3,
      background: {b: 30, g: 80, r: 200},
    },
  })
    .toFormat(format)
    .toBuffer();
}

describe('image validation and processing', () => {
  it('accepts PNG bytes and verifies the detected format', async () => {
    const processed = await processImage(await makeImage('png'));
    expect(processed.mimeType).toBe('image/png');
    expect(processed.width).toBe(8);
    expect(processed.height).toBe(5);
    expect(processed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(processed.data.length).toBeGreaterThan(0);
  });

  it('accepts JPEG bytes and reports image/jpeg', async () => {
    const processed = await processImage(await makeImage('jpeg'));
    expect(processed.mimeType).toBe('image/jpeg');
    expect(processed.width).toBe(8);
    expect(processed.height).toBe(5);
  });

  it('auto-orients and strips EXIF/metadata by re-encoding', async () => {
    const input = await sharp({
      create: {
        width: 3,
        height: 7,
        channels: 3,
        background: {b: 10, g: 20, r: 30},
      },
    })
      .jpeg()
      .withExif({IFD0: {ImageDescription: 'secret metadata'}})
      .withMetadata({orientation: 6})
      .toBuffer();

    const inputMetadata = await sharp(input).metadata();
    expect(inputMetadata.exif).toBeDefined();

    const processed = await processImage(input);
    const outputMetadata = await sharp(processed.data).metadata();
    expect(outputMetadata.exif).toBeUndefined();
    expect(outputMetadata.orientation).toBeUndefined();
    // Orientation 6 rotates 3x7 into 7x3.
    expect(processed.width).toBe(7);
    expect(processed.height).toBe(3);
  });

  it('generates thumb and medium renditions from the processed image', async () => {
    const input = await sharp({
      create: {
        width: 1280,
        height: 640,
        channels: 3,
        background: {b: 30, g: 80, r: 200},
      },
    })
      .png()
      .toBuffer();

    const processed = await processImage(input);
    const variants = await generateAssetVariants(processed);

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
  });

  it('does not upscale a small image into variants', async () => {
    const processed = await processImage(await makeImage('png'));
    await expect(generateAssetVariants(processed)).resolves.toEqual([]);
  });

  it('rejects SVG input', async () => {
    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
    );
    await expect(processImage(svg)).rejects.toBeInstanceOf(
      UnsupportedImageError,
    );
  });

  it('rejects HEIC input', async () => {
    const heic = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypheic', 'ascii'),
      Buffer.alloc(32, 0),
    ]);
    await expect(processImage(heic)).rejects.toBeInstanceOf(
      UnsupportedImageError,
    );
  });

  it('rejects malformed bytes', async () => {
    await expect(
      processImage(Buffer.from('this is not an image')),
    ).rejects.toBeInstanceOf(UnsupportedImageError);
  });

  it('enforces the pixel limit before decoding a large image', async () => {
    const input = await makeImage('png');
    await expect(
      processImage(input, {maxPixels: 8}),
    ).rejects.toBeInstanceOf(UnsupportedImageError);
  });

  it('rejects oversized input before running sharp', async () => {
    await expect(
      processImage(Buffer.alloc(256, 1), {maxBytes: 128}),
    ).rejects.toBeInstanceOf(AssetTooLargeError);
  });
});
