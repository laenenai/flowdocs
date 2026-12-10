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
