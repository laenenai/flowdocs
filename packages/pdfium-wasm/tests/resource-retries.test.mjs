import {deflateSync} from 'node:zlib';
import {expect, test} from 'vitest';
import {decodeLzwBounded} from '../js/decoders.mjs';
import {
  MAX_DECODED_DOCUMENT_BYTES,
  MAX_DECODED_STREAM_BYTES,
  checkDecodedStreamLimits,
} from '../js/resource-limits.mjs';

const LZW_WITH_FAKE_EI = Buffer.from(
  '8010400000000000000000000000000000000000000000000000000a4549200808',
  'hex',
);
const EXPECTED_PIXELS = Buffer.from(
  '41000000000000000000000000000000000000000000001400004900',
  'hex',
);

function aggregateBoundaryInlineImage() {
  const content = Buffer.concat([
    Buffer.from('q BI /W 28 /H 1 /CS /G /BPC 8 /F /LZWDecode /DP << /EarlyChange 2 0 R >> ID\n', 'latin1'),
    LZW_WITH_FAKE_EI,
    Buffer.from('\nEI Q\n', 'latin1'),
  ]);
  const chunks = [
    Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'latin1'),
    content,
    Buffer.from('\nendstream\nendobj\n2 0 obj 0 endobj\n', 'latin1'),
  ];
  const target = MAX_DECODED_DOCUMENT_BYTES - content.length - EXPECTED_PIXELS.length;
  const sizes = [MAX_DECODED_STREAM_BYTES, MAX_DECODED_STREAM_BYTES, MAX_DECODED_STREAM_BYTES];
  sizes.push(target - sizes.reduce((sum, value) => sum + value, 0));
  for (let index = 0; index < sizes.length; index++) {
    const data = deflateSync(Buffer.alloc(sizes[index]));
    chunks.push(
      Buffer.from(`${index + 3} 0 obj\n<< /Length ${data.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  }
  return Buffer.concat(chunks);
}

test('validates the independent EarlyChange retry pixel vector', () => {
  expect(Buffer.from(decodeLzwBounded(LZW_WITH_FAKE_EI, EXPECTED_PIXELS.length, 0)))
    .toEqual(EXPECTED_PIXELS);
});

test('a rejected candidate consumes no aggregate budget at the exact document boundary', () => {
  expect(() => checkDecodedStreamLimits(aggregateBoundaryInlineImage())).not.toThrow();
});
