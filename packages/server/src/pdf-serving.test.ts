import {describe, expect, it} from 'vitest';

import {pdfResponseHeaders} from './pdf-serving.js';

describe('PDF response headers', () => {
  it('serves PDFs as attachments with no-store caching and nosniff', () => {
    expect(pdfResponseHeaders('application/pdf')).toMatchObject({
      'Content-Disposition': 'attachment',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  it('leaves image responses on the existing immutable cache policy', () => {
    const headers = pdfResponseHeaders('image/png');

    expect(headers['Content-Disposition']).toBeUndefined();
    expect(headers['Cache-Control']).toBe(
      'private, max-age=3600, immutable',
    );
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });
});
