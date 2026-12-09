import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {expect, test} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';

const fixture = (name) => fileURLToPath(
  new URL(`../test-fixtures/generated/${name}`, import.meta.url),
);

const report = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../reports/pdfium-wasm-gate.json', import.meta.url)),
  'utf8',
));

test('meets the cold-start, tile-latency, and WASM-memory budgets', () => {
  // Null/absent measurements must never coerce to zero and slip through a
  // failed benchmark setup as a passing performance gate.
  expect(Number.isFinite(report.coldStartMs)).toBe(true);
  expect(Number.isFinite(report.tileP50Ms)).toBe(true);
  expect(Number.isFinite(report.tileP95Ms)).toBe(true);
  expect(Number.isFinite(report.wasmHeapBytes)).toBe(true);
  expect(report.coldStartMs).toBeLessThan(3000);
  expect(report.tileP95Ms).toBeLessThan(16);
  expect(report.wasmHeapBytes).toBeLessThan(400 * 1024 * 1024);
});

test('renders page 499 of the 500-page fixture inside the memory budget', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync(fixture('text-500-pages.pdf')));
  try {
    expect(doc.page_count()).toBe(500);
    const rgba = doc.render_tile(499, {x: 0, y: 0, w: 612, h: 792}, 1.0, 0);
    expect(rgba.length).toBe(612 * 792 * 4);
    expect(report.wasmHeapBytes).toBeLessThan(400 * 1024 * 1024);
  } finally {
    doc.free();
  }
});
