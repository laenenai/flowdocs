// Drives the real PDFium WASM build through the FlowDoc PDF facade: a valid
// document must open and report its page count, a pageless document reports
// zero, and non-PDF bytes must surface a typed OpenFailed error.
import {test, expect} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';
import {readFileSync} from 'node:fs';

test('opens a one-page PDF', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/one-page.pdf'));
  expect(doc.page_count()).toBe(1);
});

test('returns zero pages for an empty document', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/empty.pdf'));
  expect(doc.page_count()).toBe(0);
});

test('rejects non-PDF bytes with OpenFailed', async () => {
  const facade = await loadFacade();
  expect(() => facade.open_document(Buffer.from('not a pdf'))).toThrow(/OpenFailed/);
});
