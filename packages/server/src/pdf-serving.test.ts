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

  it.each([
    'application/pdf; charset=binary',
    'application/pdf;charset=binary',
    'Application/PDF',
    'APPLICATION/PDF',
    '  application/pdf  ',
    '  Application/PDF; Charset=UTF-8  ',
  ])('normalizes the PDF MIME variant %j', (mimeType) => {
    expect(pdfResponseHeaders(mimeType)).toMatchObject({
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

  it('keeps image caching when the image MIME type has parameters', () => {
    const headers = pdfResponseHeaders('Image/PNG; charset=binary');

    expect(headers['Content-Disposition']).toBeUndefined();
    expect(headers['Cache-Control']).toBe(
      'private, max-age=3600, immutable',
    );
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
  });

  it('fails closed for MIME types that are neither PDF nor image', () => {
    for (const mimeType of [
      'text/html',
      'application/octet-stream',
      'application/pdfx',
      '',
      '   ',
    ]) {
      const headers = pdfResponseHeaders(mimeType);

      expect(headers['Content-Disposition']).toBeUndefined();
      expect(headers['Cache-Control']).toBe('no-store');
      expect(headers['X-Content-Type-Options']).toBe('nosniff');
    }
  });
});
