import {readFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';
import {describe, expect, test} from 'vitest';
import {checkDecodedStreamLimits} from '../js/resource-limits.mjs';

const fixture = (name) => readFileSync(new URL(`../test-fixtures/security/${name}`, import.meta.url));

function contentPdf(content) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'latin1');
  return Buffer.concat([
    Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${data.length} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]);
}

describe('inline image discovery', () => {
  test.each(['inline-bomb-flate.pdf', 'inline-bomb-lzw.pdf', 'inline-bomb-runlength.pdf'])(
    'applies the decoded stream cap inside %s',
    (name) => {
      expect(() => checkDecodedStreamLimits(fixture(name))).toThrow(
        expect.objectContaining({code: 'ResourceLimitExceeded'}),
      );
    },
  );

  test('accepts a valid small raw inline image', () => {
    expect(() => checkDecodedStreamLimits(fixture('inline-valid.pdf'))).not.toThrow();
  });

  test.each(['inline-decode.pdf', 'inline-space-ei.pdf', 'inline-filtered-fake-ei.pdf'])(
    'accepts valid inline Decode, whitespace EI, and fake-EI candidates: %s',
    (name) => {
      expect(() => checkDecodedStreamLimits(fixture(name))).not.toThrow();
    },
  );

  test('retries a fake EI with independently resolved indirect EarlyChange parms', () => {
    expect(() => checkDecodedStreamLimits(fixture('inline-filtered-fake-ei-parms.pdf'))).not.toThrow();
  });

  test('bounds candidate count and wall time when every candidate is malformed', () => {
    const encoded = Buffer.concat([
      ...Array.from({length: 65}, () => Buffer.from([4, 65, 10, 69, 73, 32])),
      Buffer.from([128]),
    ]);
    const content = Buffer.concat([
      Buffer.from('q BI /W 5 /H 1 /CS /G /BPC 8 /F /RunLengthDecode ID\n', 'latin1'),
      encoded,
      Buffer.from('\nEI Q\n', 'latin1'),
    ]);
    const started = performance.now();
    expect(() => checkDecodedStreamLimits(contentPdf(content))).toThrow(/candidate count exceeds 64|candidate work/);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test.each([0, 9, 12, 32])('accepts ordinary whitespace %i before EI for unfiltered data', (whitespace) => {
    const content = Buffer.concat([
      Buffer.from('q BI /W 2 /H 2 /CS /G /BPC 8 ID\n', 'latin1'),
      Buffer.from([0, 64, 128, 255, whitespace]),
      Buffer.from('EI Q\n', 'latin1'),
    ]);
    expect(() => checkDecodedStreamLimits(contentPdf(content))).not.toThrow();
  });

  test('reconstructs predictors before finding a nested inline bomb', () => {
    expect(() => checkDecodedStreamLimits(fixture('inline-predictor-bomb.pdf'))).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
  });

  test('rejects inline DCT even with a valid JPEG SOF', () => {
    expect(() => checkDecodedStreamLimits(fixture('inline-dct.pdf'))).toThrow(
      expect.objectContaining({code: 'UnsupportedStreamFilter'}),
    );
  });

  test('rejects ID without a well-formed EI delimiter', () => {
    expect(() => checkDecodedStreamLimits(fixture('inline-missing-ei.pdf'))).toThrow(/EI/);
    expect(() => checkDecodedStreamLimits(contentPdf('q BI /W 1 /H 1 /CS /G /BPC 8 ID\nx\nEI')))
      .toThrow(/EI/);
  });

  test('does not mistake strings, hex strings, or BI without ID for inline images', () => {
    expect(() => checkDecodedStreamLimits(contentPdf('q (BI /W 1 ID no-EI) <4249204944> Q'))).not.toThrow();
    expect(() => checkDecodedStreamLimits(contentPdf('q BI /W 1 /H 1 Q'))).not.toThrow();
  });

  test('scans decoded Form and page content rather than only raw outer bytes', () => {
    const inline = Buffer.from('q BI /W 200000 /H 200000 /CS /G /BPC 8 ID\nx\nEI Q\n');
    const data = deflateSync(inline);
    const bytes = Buffer.concat([
      Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${data.length} /Subtype /Form /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    expect(() => checkDecodedStreamLimits(bytes)).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
  });
});
