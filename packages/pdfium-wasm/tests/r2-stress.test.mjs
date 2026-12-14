import {describe, expect, test} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';

function deepPageTree(depth) {
  const chunks = [Buffer.from('%PDF-1.7\n', 'latin1')];
  const offsets = [];
  let offset = chunks[0].length;
  const add = (text) => {
    const bytes = Buffer.from(text, 'latin1');
    offsets.push(offset);
    chunks.push(bytes);
    offset += bytes.length;
  };
  add('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  for (let index = 2; index <= depth + 1; index++) {
    const kid = index === depth + 1 ? `${depth + 2} 0 R` : `${index + 1} 0 R`;
    add(
      `${index} 0 obj\n<< /Type /Pages /Parent ${index - 1} 0 R /Kids [${kid}] /Count 1 >>\nendobj\n`,
    );
  }
  add(
    `${depth + 2} 0 obj\n<< /Type /Page /Parent ${depth + 1} 0 R /MediaBox [0 0 612 792] >>\nendobj\n`,
  );
  const xref = offset;
  let table = `xref\n0 ${depth + 3}\n0000000000 65535 f \n`;
  for (const entry of offsets) {
    table += `${String(entry).padStart(10, '0')} 00000 n \n`;
  }
  chunks.push(
    Buffer.from(
      `${table}trailer\n<< /Size ${depth + 3} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(chunks);
}

function manyObjects(count) {
  return Buffer.from(
    `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n${'4 0 obj null endobj\n'.repeat(Math.max(0, count - 3))}`,
    'latin1',
  );
}

describe('R2 object-graph stress evidence', () => {
  test('opens and renders a 1000-deep page tree within the deadline', async () => {
    const facade = await loadFacade();
    const started = performance.now();
    const doc = facade.open_document(deepPageTree(1000));
    try {
      expect(doc.page_count()).toBe(1);
      expect(doc.render_tile(0, {x: 0, y: 0, w: 100, h: 100}, 1, 0).length).toBe(40_000);
    } finally {
      doc.free();
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test('a 20000-deep page tree cannot hang the engine or worker', async () => {
    const facade = await loadFacade();
    const started = performance.now();
    const doc = facade.open_document(deepPageTree(20_000));
    try {
      expect(doc.page_count()).toBe(1);
      // PDFium may reject the page rather than render it. The contract is a
      // typed failure or a render, never an unbounded hang.
      expect(() => doc.render_tile(0, {x: 0, y: 0, w: 100, h: 100}, 1, 0)).toThrow(
        /RenderFailed|unable to load page/,
      );
    } finally {
      doc.free();
    }
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test('rejects a 50000-deep page tree at the token budget before the engine', async () => {
    const started = performance.now();
    const facade = await loadFacade();
    expect(() => facade.open_document(deepPageTree(50_000))).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
    expect(performance.now() - started).toBeLessThan(5000);
  });

  test('the 200k-object boundary is bounded by the token budget', async () => {
    const facade = await loadFacade();
    const started = performance.now();
    expect(() => facade.open_document(manyObjects(200_000))).toThrow(
      expect.objectContaining({code: 'ResourceLimitExceeded'}),
    );
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
