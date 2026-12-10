import {deflateSync} from 'node:zlib';
import {describe, expect, test} from 'vitest';
import {
  MAX_OBJECTS,
  MAX_REFERENCE_DEPTH,
  MAX_XREF_SECTIONS,
  checkDecodedStreamLimits,
} from '../js/resource-limits.mjs';

function resourceLimit(operation) {
  try {
    operation();
  } catch (error) {
    expect(error).toMatchObject({name: 'ResourceLimitError', code: 'ResourceLimitExceeded'});
    return error;
  }
  throw new Error('expected a resource-limit rejection');
}

function xrefStream(width, index = 1) {
  const data = Buffer.alloc(3 * index, 0);
  const head = Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /XRef /Size ${index} /W [${width} 0 0] /Index [0 ${index}] /Length 3 >>\nstream\n`,
    'latin1',
  );
  const objectStart = head.indexOf(Buffer.from('1 0 obj'));
  const tail = Buffer.from(
    `\nendstream\nendobj\nstartxref\n${objectStart}\n%%EOF\n`,
    'latin1',
  );
  return Buffer.concat([head, data.subarray(0, 3), tail]);
}

function manyObjects(count) {
  const objects = '1 0 obj null endobj\n'.repeat(count).slice(0, -1);
  return Buffer.from(`%PDF-1.7\n${objects}`, 'latin1');
}

function lengthChain(depth, valid = false) {
  const data = Buffer.from('q Q\n');
  const parts = ['%PDF-1.7\n1 0 obj\n<< /Length 2 0 R >>\nstream\n', data, '\nendstream\nendobj\n'];
  for (let index = 0; index < depth; index++) {
    parts.push(`${index + 2} 0 obj ${index + 2 === depth + 1 ? data.length : `${index + 3} 0 R`} endobj\n`);
  }
  if (!valid) parts.push('%%EOF\n');
  return Buffer.concat(parts.map((part) => Buffer.isBuffer(part) ? part : Buffer.from(part, 'latin1')));
}

function filterChain(depth) {
  const data = deflateSync(Buffer.from('q Q\n'));
  const parts = ['%PDF-1.7\n1 0 obj\n<< /Filter 2 0 R >>\nstream\n', data, `\nendstream\nendobj\n`];
  for (let index = 0; index < depth; index++) {
    parts.push(`${index + 2} 0 obj ${index + 2 === depth + 1 ? '/FlateDecode' : `${index + 3} 0 R`} endobj\n`);
  }
  return Buffer.concat([
    Buffer.from(parts[0], 'latin1'), data,
    ...parts.slice(2).map((part) => Buffer.from(part, 'latin1')),
  ]).toString('latin1').replace('/Filter 2 0 R >>', `/Length ${data.length} /Filter 2 0 R >>`);
}

describe('object graph budgets', () => {
  test('exposes the release budgets', () => {
    expect(MAX_OBJECTS).toBe(200_000);
    expect(MAX_REFERENCE_DEPTH).toBe(64);
    expect(MAX_XREF_SECTIONS).toBe(4_096);
  });

  test('rejects 200001 object definitions under the preflight time budget', () => {
    const started = performance.now();
    resourceLimit(() => checkDecodedStreamLimits(manyObjects(MAX_OBJECTS + 1)));
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test('accepts exactly 200000 minimal object definitions', () => {
    expect(() => checkDecodedStreamLimits(manyObjects(MAX_OBJECTS))).not.toThrow();
  });

  test('rejects a 65-object /Length reference chain', () => {
    const error = resourceLimit(() => checkDecodedStreamLimits(lengthChain(65)));
    expect(error.message).toContain('64');
  });

  test('accepts a 64-object /Length reference chain', () => {
    expect(() => checkDecodedStreamLimits(lengthChain(64, true))).not.toThrow();
  });

  test('counts depth through /Filter references', () => {
    const error = resourceLimit(() => checkDecodedStreamLimits(Buffer.from(filterChain(65), 'latin1')));
    expect(error.message).toContain('64');
    expect(() => checkDecodedStreamLimits(Buffer.from(filterChain(64), 'latin1'))).not.toThrow();
  });

  test('rejects an oversized xref /W field before decoding its chunk', () => {
    const started = performance.now();
    expect(() => checkDecodedStreamLimits(xrefStream(67_108_864))).toThrow(
      /xref stream field widths/,
    );
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test('accepts a normal narrow xref stream field layout', () => {
    expect(() => checkDecodedStreamLimits(xrefStream(1))).not.toThrow();
  });

  test('rejects more than 4096 conventional xref/trailer sections', () => {
    const bytes = Buffer.from(`%PDF-1.7\n${'xref\n0 0\ntrailer\n<< >>\n'.repeat(MAX_XREF_SECTIONS + 1)}`);
    const started = performance.now();
    resourceLimit(() => checkDecodedStreamLimits(bytes));
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test('counts standalone trailer sections without a preceding xref token', () => {
    const bytes = Buffer.from(`%PDF-1.7\n${'trailer\n<< >>\n'.repeat(MAX_XREF_SECTIONS + 1)}`);
    resourceLimit(() => checkDecodedStreamLimits(bytes));
  });
});
