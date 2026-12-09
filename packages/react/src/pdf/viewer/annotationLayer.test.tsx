// @vitest-environment jsdom
import {cleanup, fireEvent, render} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {PdfAnnotation} from '../annotations';
import type {PdfPageInfo} from '../types';
import {PdfAnnotationLayer} from './annotationLayer';
import type {PdfViewport} from './selection';

afterEach(cleanup);

const page: PdfPageInfo = {
  widthPt: 200,
  heightPt: 100,
  rotation: 0,
  cropBox: {x: 100, y: 200, w: 200, h: 100},
  mediaBox: {x: 100, y: 200, w: 200, h: 100},
  userUnit: 1,
};

const viewport: PdfViewport & PdfPageInfo = {
  ...page,
  scale: 2,
  offsetX: 7,
  offsetY: -3,
  rotation: 0,
};

function annotation(overrides: Partial<PdfAnnotation> = {}): PdfAnnotation {
  return {
    id: 'highlight-1',
    assetId: 'asset-1',
    page: 0,
    kind: 'highlight',
    geometry: {quads: [{x: 10, y: 20, w: 30, h: 12}]},
    quote: '<b>unsafe</b>',
    style: {},
    authorId: 'author-1',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    ...overrides,
  };
}

describe('PdfAnnotationLayer', () => {
  it('renders only current-page quads with non-interactive highlights', () => {
    const {container} = render(
      <PdfAnnotationLayer
        activeId={null}
        annotations={[
          annotation(),
          annotation({id: 'other-page', page: 1}),
        ]}
        onSelect={vi.fn()}
        pageIndex={0}
        viewport={viewport}
      />,
    );

    expect(container.querySelectorAll('[data-pdf-annotation]')).toHaveLength(1);
    const quad = container.querySelector<HTMLElement>(
      '[data-annotation-id="highlight-1"]',
    )!;
    expect(quad.dataset.kind).toBe('highlight');
    expect(quad.style.position).toBe('absolute');
    expect(quad.style.left).toBe('27px');
    expect(quad.style.top).toBe('133px');
    expect(quad.style.width).toBe('60px');
    expect(quad.style.height).toBe('24px');
    expect(quad.style.pointerEvents).toBe('none');
    expect(container.querySelector('b')).toBeNull();
  });

  it('centers an interactive pin on its PDF rect and reports selection', () => {
    const onSelect = vi.fn();
    const {container} = render(
      <PdfAnnotationLayer
        activeId="pin-1"
        annotations={[
          annotation({
            id: 'pin-1',
            kind: 'pin',
            geometry: {rect: {x: 90, y: 44, w: 12, h: 12}},
            quote: '<b>pin quote</b>',
          }),
        ]}
        onSelect={onSelect}
        pageIndex={0}
        viewport={viewport}
      />,
    );

    const pin = container.querySelector<HTMLButtonElement>(
      '[data-pdf-annotation-pin]',
    )!;
    expect(pin.dataset.active).toBe('true');
    expect(pin.style.pointerEvents).toBe('auto');
    expect(pin.style.left).toBe('183px');
    expect(pin.style.top).toBe('81px');
    expect(pin.textContent).toContain('<b>pin quote</b>');
    expect(pin.querySelector('b')).toBeNull();

    fireEvent.click(pin);
    expect(onSelect).toHaveBeenCalledWith('pin-1');
  });
});
