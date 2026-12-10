import {readFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';
import {describe, expect, test} from 'vitest';
import {
  MAX_DECODED_STREAM_BYTES,
  MAX_OBJECTS,
  MAX_XREF_SECTIONS,
  checkDecodedStreamLimits,
} from '../js/resource-limits.mjs';

function pdfWithStream(dictionary, data, extraObjects = '') {
  return Buffer.concat([
    Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${data.length} ${dictionary} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from(`\nendstream\nendobj\n${extraObjects}`, 'latin1'),
  ]);
}

function composedFilterChain(firstDepth, secondDepth) {
  const data = deflateSync(Buffer.from('q Q\n'));
  const objects = [];
  let objectNumber = 2;
  for (let index = 0; index < firstDepth; index++) {
    objects.push(`${objectNumber} 0 obj ${index + 1 === firstDepth ? `[${objectNumber + 1} 0 R]` : `${objectNumber + 1} 0 R`} endobj\n`);
    objectNumber++;
  }
  for (let index = 0; index < secondDepth; index++) {
    objects.push(`${objectNumber} 0 obj ${index + 1 === secondDepth ? '/FlateDecode' : `${objectNumber + 1} 0 R`} endobj\n`);
    objectNumber++;
  }
  return pdfWithStream(`/Filter 2 0 R`, data, objects.join(''));
}

function predictorReferenceDepth(firstDepth, secondDepth) {
  const data = deflateSync(Buffer.from('q Q\n'));
  const objects = [];
  let objectNumber = 2;
  for (let index = 0; index < firstDepth; index++) {
    objects.push(`${objectNumber} 0 obj ${index + 1 === firstDepth ? `<< /Predictor ${objectNumber + 1} 0 R >>` : `${objectNumber + 1} 0 R`} endobj\n`);
    objectNumber++;
  }
  for (let index = 0; index < secondDepth; index++) {
    objects.push(`${objectNumber} 0 obj ${index + 1 === secondDepth ? '1' : `${objectNumber + 1} 0 R`} endobj\n`);
    objectNumber++;
  }
  return pdfWithStream('/Filter /FlateDecode /DecodeParms 2 0 R', data, objects.join(''));
}

function indirectXrefSectionAtCap() {
  const prefix = `%PDF-1.7\n${'xref\n0 0\ntrailer\n<< >>\n'.repeat(MAX_XREF_SECTIONS)}`;
  return Buffer.concat([
    Buffer.from(prefix, 'latin1'),
    pdfWithStream('/Type 2 0 R', Buffer.alloc(0), '2 0 obj /XRef endobj\n'),
  ]);
}

function objectStreamWithDeclaredN(count) {
  const decoded = Buffer.from('6 0 << >>');
  return pdfWithStream(
    `/Type /ObjStm /N ${count} /First 4 /Filter /FlateDecode`,
    deflateSync(decoded),
  );
}

function objectStreamCollisionPdf(rawObjects, packedStreams) {
  const chunks = [rawObjects];
  for (const [index, members] of packedStreams.entries()) {
    let offset = 0;
    const pairs = [];
    const values = [];
    for (const [number, value] of members) {
      pairs.push(`${number} ${offset} `);
      values.push(value);
      offset += value.length;
    }
    const decoded = Buffer.from(`${pairs.join('')}${values.join('')}`, 'latin1');
    const data = deflateSync(decoded);
    const first = decoded.length - offset;
    chunks.push(
      `${index + 3} 0 obj\n<< /Type /ObjStm /N ${members.length} /First ${first} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`,
      data.toString('latin1'),
      '\nendstream\nendobj\n',
    );
  }
  return pdfWithStream('', deflateSync(Buffer.from('q Q\n')), chunks.join(''));
}

function rawLengthDuplicatePdf(firstLength, secondLength = firstLength) {
  const data = deflateSync(Buffer.from('q Q\n'));
  return Buffer.concat([
    Buffer.from('%PDF-1.7\n1 0 obj\n<< /Length 2 0 R >>\nstream\n', 'latin1'),
    data,
    Buffer.from(
      `\nendstream\nendobj\n2 0 obj ${firstLength} endobj\n2 0 obj ${secondLength} endobj\n`,
      'latin1',
    ),
  ]);
}

function aggregateStageBomb() {
  const final = deflateSync(Buffer.from('q Q\n'));
  const intermediate = Buffer.concat([
    final,
    Buffer.alloc(MAX_DECODED_STREAM_BYTES - final.length),
  ]);
  const encoded = deflateSync(intermediate);
  const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')];
  for (let index = 1; index <= 5; index++) {
    chunks.push(
      Buffer.from(`${index} 0 obj\n<< /Length ${encoded.length} /Filter [/FlateDecode /FlateDecode] >>\nstream\n`, 'latin1'),
      encoded,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    );
  }
  return Buffer.concat(chunks);
}

describe('composed preflight budgets', () => {
  test('shares reference depth from the filter chain into its array element', () => {
    expect(() => checkDecodedStreamLimits(composedFilterChain(32, 32))).not.toThrow();
    expect(() => checkDecodedStreamLimits(composedFilterChain(64, 64))).not.toThrow();
    expect(() => checkDecodedStreamLimits(composedFilterChain(65, 0))).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
  });

  test('unwinds parameter depth while rejecting a single over-deep chain', () => {
    expect(() => checkDecodedStreamLimits(predictorReferenceDepth(32, 32))).not.toThrow();
    expect(() => checkDecodedStreamLimits(predictorReferenceDepth(64, 64))).not.toThrow();
    expect(() => checkDecodedStreamLimits(predictorReferenceDepth(65, 0))).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
  });

  test('accepts 65 one-link sibling resolutions while a 65-link chain still fails', () => {
    let data = Buffer.from('q Q\n');
    for (let index = 0; index < 65; index++) data = deflateSync(data);
    const bytes = pdfWithStream(
      `/Filter [${Array.from({length: 65}, () => '2 0 R').join(' ')}]`,
      data,
      '2 0 obj /FlateDecode endobj\n',
    );
    expect(() => checkDecodedStreamLimits(bytes)).not.toThrow();
  });

  test('rejects a true three-node reference cycle', () => {
    const bytes = pdfWithStream(
      '/Filter 2 0 R',
      deflateSync(Buffer.from('q Q\n')),
      '2 0 obj 3 0 R endobj\n3 0 obj 4 0 R endobj\n4 0 obj 2 0 R endobj\n',
    );
    expect(() => checkDecodedStreamLimits(bytes)).toThrow(/cyclic|depth/);
  });

  test('counts an indirect /Type /XRef toward the xref section cap', () => {
    expect(() => checkDecodedStreamLimits(indirectXrefSectionAtCap())).toThrow(/xref section count exceeds 4096/);
  });

  test('charges ObjStm declared members against MAX_OBJECTS before pair validation', () => {
    expect(() => checkDecodedStreamLimits(objectStreamWithDeclaredN(MAX_OBJECTS))).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
  });

  test('does not let a self-describing ObjStm codec skip member accounting', () => {
    const jpeg = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xd9,
    ]);
    const stream = pdfWithStream(
      `/Type /ObjStm /N ${MAX_OBJECTS} /First 4 /Filter /DCTDecode`,
      jpeg,
    );
    expect(() => checkDecodedStreamLimits(stream)).toThrow();
  });

  test('rejects an ObjStm whose header does not contain exactly 2N integers', () => {
    const stream = pdfWithStream(
      '/Type /ObjStm /N 2 /First 4 /Filter /FlateDecode',
      deflateSync(Buffer.from('6 0 << >>')),
    );
    expect(() => checkDecodedStreamLimits(stream)).toThrow(/object stream|ObjStm/i);
  });

  test('accepts two identical raw /Length definitions but rejects differing values', () => {
    const dataLength = deflateSync(Buffer.from('q Q\n')).length;
    expect(() => checkDecodedStreamLimits(rawLengthDuplicatePdf(dataLength))).not.toThrow();
    expect(() => checkDecodedStreamLimits(rawLengthDuplicatePdf(dataLength, dataLength + 1))).toThrow(
      expect.objectContaining({code: 'UnsupportedStreamSyntax', message: expect.stringMatching(/ambiguous/)}),
    );
  });

  test.each([
    ['raw and packed', '2 0 obj 10 endobj\n', [[[2, '10']]]],
    ['two members in one ObjStm', '', [[[2, '10'], [2, '10']]]],
    ['members in two ObjStms', '', [[[2, '10']], [[2, '10']]]],
  ])('accepts equivalent duplicate definitions: %s', (name, raw, packed) => {
    expect(() => checkDecodedStreamLimits(objectStreamCollisionPdf(raw, packed))).not.toThrow();
  });

  test('canonicalizes raw duplicate values before comparing them', () => {
    const raw =
      '2 0 obj << /A 1 /B [ /F#6cateDecode (x) ] >> endobj\n' +
      '% an equivalent later definition with reordered dictionary entries\n' +
      '2 0 obj << /B [ /FlateDecode <7 8> ] /A +1.0 >> endobj\n';
    expect(() => checkDecodedStreamLimits(objectStreamCollisionPdf(raw, []))).not.toThrow();
  });

  test.each([
    [
      'two raw definitions plus a packed member',
      '2 0 obj 10 endobj\n2 0 obj 11 endobj\n',
      [[[2, '20']]],
    ],
    ['one raw definition plus a packed member', '2 0 obj 10 endobj\n', [[[2, '20']]]],
    ['the same member twice in one ObjStm', '', [[[2, '10'], [2, '20']]]],
    ['the same member in two ObjStms', '', [[[2, '10']], [[2, '20']]]],
  ])('rejects duplicate object ids with a typed ambiguity error: %s', (name, raw, packed) => {
    expect(() => checkDecodedStreamLimits(objectStreamCollisionPdf(raw, packed))).toThrow(
      expect.objectContaining({code: 'UnsupportedStreamSyntax', message: expect.stringMatching(/ambiguous/)}),
    );
  });

  test('rejects an uncovered packed divergence appended after the final xref', () => {
    const base = readFileSync(new URL('../test-fixtures/security/indirect-length.pdf', import.meta.url));
    const data = deflateSync(Buffer.from('4 0 48'));
    const suffix = Buffer.concat([
      Buffer.from(
        `\n99 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ${data.length} >>\nstream\n`,
        'latin1',
      ),
      data,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    expect(() => checkDecodedStreamLimits(Buffer.concat([base, suffix]))).toThrow(
      expect.objectContaining({code: 'UnsupportedStreamSyntax', message: expect.stringMatching(/ambiguous/)}),
    );
  });

  test('charges intermediate stages to the aggregate even when every final stream is tiny', () => {
    expect(() => checkDecodedStreamLimits(aggregateStageBomb())).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
  });
});
