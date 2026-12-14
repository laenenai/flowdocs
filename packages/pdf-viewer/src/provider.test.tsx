// @vitest-environment jsdom
import {cleanup, render, screen} from '@testing-library/react';
import {afterEach, describe, expect, it} from 'vitest';
import {
  PDF_THUMBNAIL_MAX_EDGE,
  PdfProvider,
  usePdf,
  usePdfThumbnailScope,
} from './PdfProvider';
import type {PdfRenderer} from './renderer';

afterEach(cleanup);

function Probe() {
  const pdf = usePdf();
  const scope = usePdfThumbnailScope();
  return <output>{`${pdf === null ? 'none' : 'pdf'}:${
    scope === null ? 'none' : 'scope'
  }`}</output>;
}

describe('PdfProvider package contract', () => {
  it('is a safe no-op without a value', () => {
    render(
      <PdfProvider>
        <Probe />
      </PdfProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('none:none');
  });

  it('provides the wired value and a thumbnail scope', () => {
    const renderer: PdfRenderer = {
      open: async () => {
        throw new Error('unused');
      },
    };
    render(
      <PdfProvider value={{renderer, loadBytes: async () => new ArrayBuffer(0)}}>
        <Probe />
      </PdfProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('pdf:scope');
  });

  it('withholds the scope when pdfEnabled is false', () => {
    const renderer: PdfRenderer = {
      open: async () => {
        throw new Error('unused');
      },
    };
    render(
      <PdfProvider
        value={{pdfEnabled: false, renderer, loadBytes: async () => new ArrayBuffer(0)}}
      >
        <Probe />
      </PdfProvider>,
    );
    expect(screen.getByRole('status').textContent).toBe('pdf:none');
  });

  it('exports the cover budget', () => {
    expect(PDF_THUMBNAIL_MAX_EDGE).toBe(320);
  });
});
