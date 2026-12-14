// Compare real PDFium tiles with a pdftoppm rendering made at 144 DPI (2x).
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {expect, test} from 'vitest';
import {
  comparePng,
  decodePng,
  rgbaToPng,
} from '../../../scripts/pdf-corpus/compare.mjs';
import {loadFacade} from '../test-helpers/load-facade.mjs';

const referencePng = readFileSync('test-fixtures/shapes-reference.png');
const reference180Png = readFileSync('test-fixtures/shapes-rotate-180-reference.png');
const reference126DpiPng = readFileSync('test-fixtures/shapes-reference-126dpi.png');
const referenceSha256 = 'b8e1abb2f41ab2f14b045d02258bf785d052a0981d07e3f698a7a9d088d4a00b';

test('renders a complete page as RGBA matching the pdftoppm reference', async () => {
  expect(createHash('sha256').update(referencePng).digest('hex')).toBe(referenceSha256);
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const rgba = doc.render_tile(0, {x: 0, y: 0, w: 612, h: 792}, 2.0, 0);
    expect(rgba.length).toBe(1224 * 1584 * 4);
    const png = await rgbaToPng(rgba, 1224, 1584);
    const comparison = comparePng(png, referencePng);
    expect(
      comparison.mismatchRatio,
      `${comparison.mismatchedPixels}/${comparison.totalPixels} mismatched pixels; max channel delta ${comparison.maxChannelDifference}`,
    ).toBeLessThan(0.005);
  } finally {
    doc.free();
  }
});

test('clips in bottom-left PDF coordinates', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const clip = {x: 30, y: 30, w: 550, h: 730};
    const scale = 2;
    const rgba = doc.render_tile(0, clip, scale, 0);
    expect(rgba.length).toBe(1100 * 1460 * 4);
    const expected = crop(referenceImage(), clip, scale, 0);
    const png = await rgbaToPng(rgba, 1100, 1460);
    const comparison = comparePng(png, await rgbaToPng(expected.data, expected.width, expected.height));
    expect(comparison.mismatchRatio).toBeLessThan(0.005);
  } finally {
    doc.free();
  }
});

test('rotates a clipped tile by 90 and 270 degrees clockwise', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const clip = {x: 30, y: 30, w: 550, h: 730};
    const scale = 2;
    const clipped = crop(referenceImage(), clip, scale, 0);
    for (const rotation of [90, 270]) {
      const rgba = doc.render_tile(0, clip, scale, rotation);
      const width = 1460;
      const height = 1100;
      expect(rgba.length).toBe(width * height * 4);
      const expected = rotateClockwise(clipped, rotation / 90);
      const png = await rgbaToPng(rgba, width, height);
      const comparison = comparePng(png, await rgbaToPng(expected.data, expected.width, expected.height));
      expect(comparison.mismatchRatio, `rotation ${rotation}`).toBeLessThan(0.005);
    }
  } finally {
    doc.free();
  }
});

test('clips a 180-degree tile using a non-zero bottom-left y origin', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const rgba = doc.render_tile(0, {x: 30, y: 100, w: 550, h: 500}, 2, 180);
    expect(rgba.length).toBe(1100 * 1000 * 4);
    // Independent crop of Poppler's direct /Rotate 180 rendering. The rotated
    // device crop starts at (right, bottom) = (32, 100) PDF points.
    const expected = cropDevice(decodePng(reference180Png), 64, 200, 1100, 1000);
    const png = await rgbaToPng(rgba, 1100, 1000);
    const comparison = comparePng(png, await rgbaToPng(expected.data, expected.width, expected.height));
    expect(comparison.mismatchRatio).toBeLessThan(0.005);
  } finally {
    doc.free();
  }
});

test('aligns asymmetric fractional-scale tiles to rounded device boundaries', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const rgba = doc.render_tile(0, {x: 30.25, y: 40.5, w: 531.25, h: 700.25}, 1.75, 0);
    expect(rgba.length).toBe(930 * 1225 * 4);
    const expected = cropDevice(decodePng(reference126DpiPng), 53, 90, 930, 1225);
    const png = await rgbaToPng(rgba, 930, 1225);
    const comparison = comparePng(png, await rgbaToPng(expected.data, expected.width, expected.height));
    expect(comparison.mismatchRatio).toBeLessThan(0.005);
  } finally {
    doc.free();
  }
});

test('keeps fractional right and bottom edge tiles on the same sampling origin', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const rgba = doc.render_tile(0, {x: 80.5, y: 0, w: 531.5, h: 700.25}, 1.75, 0);
    expect(rgba.length).toBe(930 * 1225 * 4);
    const expected = cropDevice(decodePng(reference126DpiPng), 141, 161, 930, 1225);
    const png = await rgbaToPng(rgba, 930, 1225);
    const comparison = comparePng(png, await rgbaToPng(expected.data, expected.width, expected.height));
    expect(comparison.mismatchRatio).toBeLessThan(0.005);
  } finally {
    doc.free();
  }
});

test('reports render failures with a stable error code', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/shapes.pdf'));
  try {
    const fullPage = {x: 0, y: 0, w: 612, h: 792};
    for (const [page, clip, scale, rotation] of [
      [1, fullPage, 2, 0],
      [0, fullPage, 0, 0],
      [0, fullPage, 2, 45],
      [0, {...fullPage, w: 0}, 2, 0],
    ]) {
      expect(() => doc.render_tile(page, clip, scale, rotation)).toThrow(/RenderFailed/);
    }
  } finally {
    doc.free();
  }
});

function referenceImage() {
  return decodePng(referencePng);
}

function crop(image, clip, scale, rotation) {
  if (rotation !== 0) throw new Error('crop expects the unrotated reference');
  const width = Math.round(clip.w * scale);
  const height = Math.round(clip.h * scale);
  const startX = Math.round(clip.x * scale);
  const startY = Math.round((792 - clip.y - clip.h) * scale);
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const source = ((startY + y) * image.width + startX) * 4;
    image.data.copy(data, y * width * 4, source, source + width * 4);
  }
  return {width, height, data};
}

function cropDevice(image, startX, startY, width, height) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const source = ((startY + y) * image.width + startX) * 4;
    image.data.copy(data, y * width * 4, source, source + width * 4);
  }
  return {width, height, data};
}

function rotateClockwise(image, quarterTurns) {
  if (quarterTurns === 0) return image;
  const data = Buffer.alloc(image.data.length);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const source = (y * image.width + x) * 4;
      const target = (x * image.height + image.height - 1 - y) * 4;
      image.data.copy(data, target, source, source + 4);
    }
  }
  return rotateClockwise({width: image.height, height: image.width, data}, quarterTurns - 1);
}
