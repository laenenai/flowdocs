import {describe, expect, test} from 'vitest';
import {
  accountDctImage,
  accountImageXObject,
} from '../js/decoders.mjs';
import {ResourceLimitError, checkDecodedStreamLimits} from '../js/resource-limits.mjs';

const number = (value) => ({type: 'number', value});
const name = (value) => ({type: 'name', value});
const array = (values) => ({type: 'array', values});
const dictionary = (entries) => ({type: 'dict', entries: new Map(entries)});

function jpeg(width, height, components = 1, precision = 8, marker = 0xc0) {
  const bytes = [0xff, 0xd8, 0xff, marker, 0, 8 + 3 * components, precision];
  bytes.push(height >>> 8, height & 0xff, width >>> 8, width & 0xff, components);
  for (let component = 0; component < components; component++) {
    bytes.push(component + 1, 0x11, 0);
  }
  return Uint8Array.from([...bytes, 0xff, 0xd9]);
}

function encodedPdf(filter, data, dictionaryText = '') {
  return Buffer.concat([
    Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${data.length} /Filter /${filter} ${dictionaryText} >>\nstream\n`, 'latin1'),
    Buffer.from(data),
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);
}

describe('self describing image and row accounting', () => {
  test('reads JPEG SOF dimensions, precision, and components', () => {
    const dict = dictionary([
      ['Width', number(3)], ['Height', number(2)], ['ColorSpace', name('DeviceRGB')],
    ]);
    expect(accountDctImage(dict, {resolve: (value) => value}, jpeg(3, 2, 3)))
      .toEqual({sourceBytes: 18, decodedBytes: 24});
  });

  test.each([
    0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
  ])('recognizes JPEG SOF marker 0x%s', (marker) => {
    expect(accountDctImage(dictionary([]), {}, jpeg(3, 2, 1, 8, marker)))
      .toEqual({sourceBytes: 6, decodedBytes: 24});
  });

  test('rejects dictionary/JPEG dimension and component mismatches', () => {
    const wrongWidth = dictionary([
      ['Width', number(4)], ['Height', number(2)], ['ColorSpace', name('DeviceRGB')],
    ]);
    expect(() => accountDctImage(wrongWidth, {resolve: (value) => value}, jpeg(3, 2, 3))).toThrow();
    const wrongColor = dictionary([
      ['Width', number(3)], ['Height', number(2)], ['ColorSpace', name('DeviceGray')],
    ]);
    expect(() => accountDctImage(wrongColor, {resolve: (value) => value}, jpeg(3, 2, 3))).toThrow();
  });

  test('fails closed when DCT has no SOF segment', () => {
    expect(() => accountDctImage(dictionary([]), {}, Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])))
      .toThrow();
    expect(() => checkDecodedStreamLimits(encodedPdf('DCTDecode', [0xff, 0xd8, 0xff, 0xd9])))
      .toThrow();
  });

  test.each(['JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode'])('rejects unsupported image codec %s', (filter) => {
    expect(() => checkDecodedStreamLimits(encodedPdf(filter, [0]))).toThrow(
      expect.objectContaining({code: 'UnsupportedStreamFilter'}),
    );
  });

  test('uses the nested DeviceN names array length', () => {
    const names = Array.from({length: 32}, (_, index) => name(`Ink${index}`));
    const image = dictionary([
      ['Width', number(64_000_000)], ['Height', number(1)],
      ['BitsPerComponent', number(1)],
      ['ColorSpace', array([name('DeviceN'), array(names), name('DeviceCMYK')])],
    ]);
    expect(() => accountImageXObject(image, {})).toThrow(ResourceLimitError);
  });

  test('charges every row byte for a 1 by 64M one-bit image', () => {
    const image = dictionary([
      ['Width', number(1)], ['Height', number(64_000_000)],
      ['BitsPerComponent', number(1)], ['ColorSpace', name('DeviceGray')],
    ]);
    expect(accountImageXObject(image, {})).toEqual({sourceBytes: 64_000_000, decodedBytes: 256_000_000});
  });

  test('charges the decoded bitmap, so two large images exceed the aggregate', () => {
    const image = (number) => Buffer.from(
      `%PDF-1.7\n${number} 0 obj\n<< /Type /XObject /Subtype /Image /Width 8000 /Height 8000 /ColorSpace /DeviceGray /Length 1 >>\nstream\nx\nendstream\nendobj\n`,
      'latin1',
    );
    expect(() => checkDecodedStreamLimits(Buffer.concat([image(1), image(2)]))).toThrow(
      /decoded document streams exceed/,
    );
  });

  test.each([0, -1, 1.5])('rejects malformed dimension %s', (width) => {
    const image = dictionary([
      ['Width', number(width)], ['Height', number(8)], ['ColorSpace', name('DeviceGray')],
    ]);
    expect(() => accountImageXObject(image, {})).toThrow();
  });

  test('rejects nonintegral bits per component', () => {
    const image = dictionary([
      ['Width', number(8)], ['Height', number(8)],
      ['BitsPerComponent', number(1.5)], ['ColorSpace', name('DeviceGray')],
    ]);
    expect(() => accountImageXObject(image, {})).toThrow();
  });
});
