import {readFileSync} from 'node:fs';
import {expect, test} from 'vitest';
import {loadFacade} from '../test-helpers/load-facade.mjs';

test('extracts text in PDFium reading order with Unicode scripts', async () => {
  const facade = await loadFacade();
  const doc = facade.open_document(readFileSync('test-fixtures/two-columns-cjk.pdf'));
  try {
    const chars = doc.text_page(0);
    const text = chars.map(c => String.fromCodePoint(c.unicode)).join('');
    expect(text.indexOf('Heading')).toBeLessThan(text.indexOf('Left column'));
    expect(text.indexOf('Left column')).toBeLessThan(text.indexOf('Right column'));
    expect(text).toContain('日本語');
    expect(text).toContain('العربية');
    expect(text).toContain('עברית');
  } finally {
    doc.free();
  }
});
