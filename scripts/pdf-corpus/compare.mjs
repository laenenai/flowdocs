#!/usr/bin/env node
// Pixel comparison helpers for the PDF render tests. The decoder supports the
// non-interlaced, 8-bit grayscale/RGB(A) PNGs produced by pdftoppm.
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {deflateSync, inflateSync} from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export async function rgbaToPng(rgba, width, height) {
  const pixels = Buffer.from(rgba.buffer ?? rgba, rgba.byteOffset ?? 0, rgba.byteLength);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new TypeError('PNG dimensions must be positive integers');
  }
  if (pixels.length !== width * height * 4) {
    throw new RangeError(`expected ${width * height * 4} RGBA bytes, received ${pixels.length}`);
  }

  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    pixels.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanlines, {level: 9})),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function decodePng(input) {
  const png = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new TypeError('not a PNG file');
  let offset = 8;
  let header;
  const idat = [];
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > png.length) throw new TypeError('truncated PNG chunk');
    if (type === 'IHDR') {
      header = {
        width: png.readUInt32BE(start),
        height: png.readUInt32BE(start + 4),
        depth: png[start + 8],
        color: png[start + 9],
        compression: png[start + 10],
        filter: png[start + 11],
        interlace: png[start + 12],
      };
    } else if (type === 'IDAT') {
      idat.push(png.subarray(start, end));
    }
    offset = end + 4;
    if (type === 'IEND') break;
  }
  if (!header || header.depth !== 8 || header.compression !== 0 || header.filter !== 0 || header.interlace !== 0) {
    throw new TypeError('expected a non-interlaced 8-bit PNG');
  }
  const channels = {0: 1, 2: 3, 4: 2, 6: 4}[header.color];
  if (channels === undefined) throw new TypeError(`unsupported PNG color type ${header.color}`);
  const {width, height} = header;
  const stride = width * channels;
  const inflated = inflateSync(Buffer.concat(idat));
  if (inflated.length !== (stride + 1) * height) throw new TypeError('unexpected PNG scanline length');
  const samples = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = inflated[rowStart];
    for (let x = 0; x < stride; x++) {
      const raw = inflated[rowStart + 1 + x];
      const left = x >= channels ? samples[y * stride + x - channels] : 0;
      const above = y > 0 ? samples[(y - 1) * stride + x] : 0;
      const upperLeft = y > 0 && x >= channels ? samples[(y - 1) * stride + x - channels] : 0;
      samples[y * stride + x] = (raw + unfilter(filter, left, above, upperLeft)) & 255;
    }
  }

  const data = Buffer.alloc(width * height * 4, 255);
  for (let i = 0; i < width * height; i++) {
    const source = i * channels;
    const target = i * 4;
    if (header.color === 0 || header.color === 4) {
      data[target] = data[target + 1] = data[target + 2] = samples[source];
      if (channels === 2) data[target + 3] = samples[source + 1];
    } else {
      data[target] = samples[source];
      data[target + 1] = samples[source + 1];
      data[target + 2] = samples[source + 2];
      if (channels === 4) data[target + 3] = samples[source + 3];
    }
  }
  return {width, height, data};
}

export function comparePng(actualInput, referenceInput) {
  const actual = decodePng(actualInput);
  const reference = decodePng(referenceInput);
  if (actual.width !== reference.width || actual.height !== reference.height) {
    throw new RangeError(
      `PNG dimensions differ: ${actual.width}x${actual.height} versus ${reference.width}x${reference.height}`,
    );
  }
  let mismatchedPixels = 0;
  let maxChannelDifference = 0;
  for (let i = 0; i < actual.data.length; i += 4) {
    let differs = false;
    for (let channel = 0; channel < 4; channel++) {
      const difference = Math.abs(actual.data[i + channel] - reference.data[i + channel]);
      maxChannelDifference = Math.max(maxChannelDifference, difference);
      differs ||= difference !== 0;
    }
    if (differs) mismatchedPixels++;
  }
  const totalPixels = actual.width * actual.height;
  return {mismatchedPixels, totalPixels, mismatchRatio: mismatchedPixels / totalPixels, maxChannelDifference};
}

export function mismatchRatio(actual, reference) {
  return comparePng(actual, reference).mismatchRatio;
}

function unfilter(filter, left, above, upperLeft) {
  switch (filter) {
    case 0: return 0;
    case 1: return left;
    case 2: return above;
    case 3: return Math.floor((left + above) / 2);
    case 4: return paeth(left, above, upperLeft);
    default: throw new TypeError(`unsupported PNG filter ${filter}`);
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [actualPath, referencePath, thresholdArg = '0.005'] = process.argv.slice(2);
  if (!actualPath || !referencePath) {
    console.error('usage: node scripts/pdf-corpus/compare.mjs ACTUAL.png REFERENCE.png [MAX_MISMATCH_RATIO]');
    process.exit(2);
  }
  const comparison = comparePng(readFileSync(actualPath), readFileSync(referencePath));
  const threshold = Number(thresholdArg);
  console.log(JSON.stringify({...comparison, threshold}));
  if (!(comparison.mismatchRatio < threshold)) process.exit(1);
}
