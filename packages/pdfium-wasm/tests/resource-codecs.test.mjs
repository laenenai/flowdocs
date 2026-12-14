import {readFileSync} from 'node:fs';
import {describe, expect, test} from 'vitest';
import {
  DecodeError,
  MAX_IMAGE_PIXELS,
  accountImageXObject,
  decodeLzwBounded,
  decodeRunLengthBounded,
} from '../js/decoders.mjs';
import {
  MAX_DECODED_DOCUMENT_BYTES,
  MAX_DECODED_STREAM_BYTES,
  ResourceLimitError,
  checkDecodedStreamLimits,
} from '../js/resource-limits.mjs';

const fixture = (name) => readFileSync(new URL(`../test-fixtures/security/${name}`, import.meta.url));
const number = (value) => ({type: 'number', value});
const name = (value) => ({type: 'name', value});
const dictionary = (entries) => ({type: 'dict', entries: new Map(entries)});

function packLzw(codes, earlyChange = 1) {
  const bytes = [];
  let bits = 0;
  let pending = 0;
  let width = 9;
  let nextCode = 258;
  let previous = -1;
  for (const code of codes) {
    pending = (pending << width) | code;
    bits += width;
    while (bits >= 8) {
      bits -= 8;
      bytes.push((pending >>> bits) & 0xff);
      pending &= (1 << bits) - 1;
    }
    if (code === 256) {
      width = 9;
      nextCode = 258;
      previous = -1;
    } else if (code !== 257) {
      if (previous !== -1 && nextCode < 4096) {
        nextCode++;
        if (nextCode + earlyChange >= (1 << width) && width < 12) width++;
      }
      previous = code;
    }
  }
  if (bits > 0) bytes.push((pending << (8 - bits)) & 0xff);
  return Uint8Array.from(bytes);
}

function lzwBomb(target) {
  const codes = [256, 0];
  let decoded = 1;
  for (let code = 258; code <= 4094; code++) {
    codes.push(code);
    decoded += code - 256;
  }
  while (decoded <= target) {
    codes.push(4094);
    decoded += 4094 - 256;
  }
  codes.push(257);
  return packLzw(codes);
}

function expectLimit(operation) {
  let violation;
  try {
    operation();
  } catch (error) {
    violation = error;
  }
  expect(violation).toBeInstanceOf(ResourceLimitError);
  expect(violation).toMatchObject({name: 'ResourceLimitError', code: 'ResourceLimitExceeded'});
}

describe('bounded stream decoders', () => {
  test('decodes a small LZW sequence and rejects its expansion bomb at the cap', () => {
    expect(Buffer.from(decodeLzwBounded(packLzw([256, 65, 65, 65, 257]), 3)).toString()).toBe('AAA');
    expectLimit(() => decodeLzwBounded(packLzw([256, 65, 65, 65, 257]), 2));
    expectLimit(() => decodeLzwBounded(lzwBomb(1024 * 1024), 4096));
  });

  test('decodes an independent EarlyChange zero vector across the 9/10-bit boundary', () => {
    const codes = [256, ...Array.from({length: 600}, () => 65), 257];
    const decoded = decodeLzwBounded(packLzw(codes, 0), 600, 0);
    expect(decoded.byteLength).toBe(600);
    expect(decoded.every((byte) => byte === 65)).toBe(true);
  });

  test.each([
    '/DecodeParms << /EarlyChange 0 >>',
    '/DecodeParms 2 0 R',
    '/DecodeParms [<< /EarlyChange 0 >>]',
    '/DecodeParms [2 0 R]',
  ])('resolves LZW EarlyChange zero through direct, indirect, and array parms: %s', (parms) => {
    const codes = [256, ...Array.from({length: 600}, () => 65), 257];
    const data = Buffer.from(packLzw(codes, 0));
    const bytes = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${data.length} /Filter [/LZWDecode] ${parms} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream\nendobj\n2 0 obj\n<< /EarlyChange 0 >>\nendobj\n', 'latin1'),
    ]);
    expect(() => checkDecodedStreamLimits(bytes)).not.toThrow();
  });

  test('reconstructs an LZW predictor before validating ObjStm contents', () => {
    const decoded = Buffer.from('6 0 << >>');
    const encoded = Uint8Array.from([2, ...decoded]);
    const data = Buffer.from(packLzw([256, ...encoded, 257]));
    const bytes = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${data.length} /Type /ObjStm /N 1 /First 4 /Filter /LZWDecode /DecodeParms << /Predictor 12 /Colors 1 /BitsPerComponent 8 /Columns 9 >> >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    expect(() => checkDecodedStreamLimits(bytes)).not.toThrow();
  });

  test('reports malformed LZW as DecodeError', () => {
    expect(() => decodeLzwBounded(Uint8Array.of(0xff), 1024)).toThrow(DecodeError);
  });

  test('decodes RunLength literals and stops a run bomb at the cap', () => {
    const encoded = Uint8Array.from([2, 65, 66, 67, 254, 90, 128]);
    expect(Buffer.from(decodeRunLengthBounded(encoded, 6)).toString()).toBe('ABCZZZ');
    expectLimit(() => decodeRunLengthBounded(Uint8Array.from([129, 0]), 127));
    const bomb = Buffer.alloc(2 * 8193);
    for (let offset = 0; offset < bomb.length; offset += 2) bomb[offset] = 129;
    expectLimit(() => decodeRunLengthBounded(bomb, 1024 * 1024));
  });

  test('reports truncated RunLength input as DecodeError', () => {
    expect(() => decodeRunLengthBounded(Uint8Array.from([2, 65]), 100)).toThrow(DecodeError);
  });
});

describe('image XObject accounting', () => {
  test('uses exact component and ceiling arithmetic', () => {
    const image = dictionary([
      ['Width', number(3)], ['Height', number(2)],
      ['BitsPerComponent', number(4)], ['ColorSpace', name('DeviceRGB')],
    ]);
    expect(accountImageXObject(image, {})).toEqual({sourceBytes: 10, decodedBytes: 24});
    const mask = dictionary([
      ['Width', number(9)], ['Height', number(1)],
      ['ImageMask', {type: 'keyword', value: 'true'}],
    ]);
    expect(accountImageXObject(mask, {})).toEqual({sourceBytes: 2, decodedBytes: 36});
  });

  test('rejects a 200000 square image by dimensions', () => {
    const image = dictionary([
      ['Width', number(200_000)], ['Height', number(200_000)],
      ['BitsPerComponent', number(8)], ['ColorSpace', name('DeviceGray')],
    ]);
    expectLimit(() => accountImageXObject(image, {}));
  });

  test('accepts exactly 64M pixels when decoded bytes fit the stream cap', () => {
    const image = dictionary([
      ['Width', number(8000)], ['Height', number(8000)],
      ['ColorSpace', name('DeviceGray')],
    ]);
    expect(MAX_IMAGE_PIXELS).toBe(64_000_000);
    expect(accountImageXObject(image, {})).toEqual({sourceBytes: 64_000_000, decodedBytes: 256_000_000});
  });

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('rejects invalid dimension %s', (width) => {
    const image = dictionary([['Width', number(width)], ['Height', number(1)]]);
    expectLimit(() => accountImageXObject(image, {}));
  });

  test('rejects an otherwise legal pixel count that exceeds decoded bytes', () => {
    const image = dictionary([
      ['Width', number(8000)], ['Height', number(8000)], ['ColorSpace', name('DeviceCMYK')],
    ]);
    expectLimit(() => accountImageXObject(image, {}));
  });
});

describe('codec-aware PDF preflight', () => {
  test.each(['stream-bomb-lzw.pdf', 'stream-bomb-runlength.pdf'])('rejects %s within the tolerant wall-clock bound', (name) => {
    const started = performance.now();
    expectLimit(() => checkDecodedStreamLimits(fixture(name)));
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test.each(['stacked-filters.pdf', 'stacked-flate-bomb.pdf'])('caps every stage in %s', (name) => {
    expectLimit(() => checkDecodedStreamLimits(fixture(name)));
  });

  test('accepts the large image dimension boundary and rejects the huge image', () => {
    expect(() => checkDecodedStreamLimits(fixture('image-valid-large.pdf'))).not.toThrow();
    expectLimit(() => checkDecodedStreamLimits(fixture('image-huge.pdf')));
  });

  test('fails closed on /Crypt instead of handing compressed bytes to the engine', () => {
    expect(() => checkDecodedStreamLimits(fixture('crypt-filter.pdf'))).toThrow(/Crypt/);
  });

  test('retains the 64 MiB stream and 256 MiB aggregate budgets', () => {
    expect(MAX_DECODED_STREAM_BYTES).toBe(64 * 1024 * 1024);
    expect(MAX_DECODED_DOCUMENT_BYTES).toBe(256 * 1024 * 1024);
  });
});
