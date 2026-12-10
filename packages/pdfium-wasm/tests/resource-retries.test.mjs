import {deflateSync} from 'node:zlib';
import pako from 'pako';
import {expect, test} from 'vitest';
import {decodeFlateBounded, decodeLzwBounded} from '../js/decoders.mjs';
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
  // The inline image is charged at the bitmap rate (4 bytes/pixel), not the
  // 28-byte LZW source sample. Leave exactly the remaining aggregate budget.
  const imageCharge = EXPECTED_PIXELS.length * 4;
  const target = MAX_DECODED_DOCUMENT_BYTES - content.length - imageCharge;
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

function documentWideCandidateWork() {
  const group = Buffer.concat([
    Buffer.alloc(2000),
    Buffer.from([4, 65, 10, 69, 73, 32]),
  ]);
  for (let offset = 0; offset < 2000; offset += 2) group[offset] = 129;
  const width = 33 * 1000 * 128 + 33 * 5;
  const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')];
  for (let image = 0; image < 2; image++) {
    const content = Buffer.concat([
      Buffer.from(`q BI /W ${width} /H 1 /CS /G /BPC 8 /F /RunLengthDecode ID\n`, 'latin1'),
      ...Array.from({length: 33}, () => group),
      Buffer.from([128]),
      Buffer.from('\nEI Q\n', 'latin1'),
    ]);
    chunks.push(
      Buffer.from(`${image + 1} 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'latin1'),
      content,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  }
  return Buffer.concat(chunks);
}

test('instruments decoder output emitted before a malformed Flate stream fails', () => {
  let produced = 0;
  const corrupted = deflateSync(Buffer.alloc(2 * 1024 * 1024));
  corrupted[corrupted.length - 1] ^= 0xff;
  expect(() => decodeFlateBounded(
    corrupted,
    MAX_DECODED_STREAM_BYTES,
    pako,
    (amount) => { produced += amount; },
  )).toThrow();
  expect(produced).toBeGreaterThan(1024 * 1024);
  expect(produced).toBeLessThanOrEqual(MAX_DECODED_STREAM_BYTES);
});

test('tracks attempted decode bytes across all inline images under one work budget', () => {
  let failure;
  try {
    checkDecodedStreamLimits(documentWideCandidateWork());
  } catch (error) {
    failure = error;
  }
  expect(failure).toMatchObject({code: 'ResourceLimitExceeded'});
  expect(failure.message).toContain('candidate count exceeds 64');
  const attempted = Number(failure.message.match(/candidateBytes=(\d+)/)?.[1]);
  expect(attempted).toBeGreaterThan(9_000_000);
  expect(attempted).toBeLessThanOrEqual(MAX_DECODED_DOCUMENT_BYTES);
});

test('validates the independent EarlyChange retry pixel vector', () => {
  expect(Buffer.from(decodeLzwBounded(LZW_WITH_FAKE_EI, EXPECTED_PIXELS.length, 0)))
    .toEqual(EXPECTED_PIXELS);
});

test('a rejected candidate consumes no aggregate budget at the exact document boundary', () => {
  expect(() => checkDecodedStreamLimits(aggregateBoundaryInlineImage())).not.toThrow();
}, 30_000);
