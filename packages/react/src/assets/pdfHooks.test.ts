import {describe, expect, it} from 'vitest';
import type {PdfAssetMetadata} from 'flowdoc-pdf/core';
import type {AssetSummary, AssetsConfig} from './types';

describe('AssetsConfig.pdf and AssetSummary PDF metadata', () => {
  const pdfMetadata: PdfAssetMetadata = {
    pageCount: 12,
    mediaBox: {x: 0, y: 0, w: 612, h: 792},
    cropBox: {x: 0, y: 0, w: 612, h: 792},
    rotation: 0,
    userUnit: 1,
  };

  it('accepts the optional pdf hooks and paged summary fields', async () => {
    const summary: AssetSummary = {
      id: 'asset-pdf-1',
      mimeType: 'application/pdf',
      byteSize: 4096,
      width: 612,
      height: 792,
      sha256: '0'.repeat(64),
      pageCount: 12,
      pdfMetadata,
    };
    const assets: AssetsConfig = {
      upload: async () => summary,
      fetch: async () => new Blob(['pdf'], {type: 'application/pdf'}),
      pdf: {
        metadata: async () => pdfMetadata,
        loadBytes: async () => new ArrayBuffer(8),
        loadThumbnail: async () => new Blob(['thumb'], {type: 'image/jpeg'}),
      },
    };

    expect(await assets.pdf?.metadata?.('asset-pdf-1')).toEqual(pdfMetadata);
    expect(summary.pdfMetadata?.pageCount).toBe(12);
  });

  it('keeps every pdf hook optional', () => {
    const assets: AssetsConfig = {fetch: async () => new Blob(), upload: async () => ({
      id: 'asset-1',
      mimeType: 'image/png',
      byteSize: 1,
      width: null,
      height: null,
      sha256: '00',
    })};
    expect(assets.pdf).toBeUndefined();
    const partial: AssetsConfig['pdf'] = {loadThumbnail: async () => new Blob()};
    expect(typeof partial.loadThumbnail).toBe('function');
  });
});
