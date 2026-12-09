// @vitest-environment jsdom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {applyFindHighlights, findMatches} from './find';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('findMatches', () => {
  it('finds case-insensitive matches with zero-based pages and text ranges', () => {
    expect(findMatches(['Alpha beta ALPHA', 'alpha'], 'AlPhA')).toEqual([
      {page: 0, start: 0, end: 5},
      {page: 0, start: 11, end: 16},
      {page: 1, start: 0, end: 5},
    ]);
  });

  it.each(['ος', 'ΟΣ'])(
    'preserves contextual whole-string folding for query %s',
    (query) => {
      expect(findMatches(['ΟΣ'], query)).toEqual([
        {page: 0, start: 0, end: 2},
      ]);
    },
  );

  it.each(['Σ', 'σ'])(
    'normalizes final and medial sigma for query %s',
    (query) => {
      expect(findMatches(['ΟΣ'], query)).toEqual([
        {page: 0, start: 1, end: 2},
      ]);
    },
  );

  it('matches a sigma-containing prefix regardless of its context', () => {
    expect(findMatches(['ΟΣΑ'], 'ΟΣ')).toEqual([
      {page: 0, start: 0, end: 2},
    ]);
  });

  it('maps an expanding lowercase character back to the original range', () => {
    expect(findMatches(['İ'], 'İ')).toEqual([{page: 0, start: 0, end: 1}]);
  });

  it('preserves match ranges when an expansion precedes normal text', () => {
    expect(findMatches(['İ alpha'], 'alpha')).toEqual([
      {page: 0, start: 2, end: 7},
    ]);
  });

  it('preserves repeated match ranges after a lowercase expansion', () => {
    expect(findMatches(['İabcabc'], 'abc')).toEqual([
      {page: 0, start: 1, end: 4},
      {page: 0, start: 4, end: 7},
    ]);
  });

  it('returns no matches for an empty query or absent text', () => {
    expect(findMatches(['something'], '')).toEqual([]);
    expect(findMatches(['something'], 'missing')).toEqual([]);
  });
});

describe('applyFindHighlights', () => {
  function layerWithText(): HTMLDivElement {
    const layer = document.createElement('div');
    for (const [text, start, end] of [
      ['hel', 0, 3],
      ['lo', 3, 5],
    ] as const) {
      const span = document.createElement('span');
      span.dataset.textStart = String(start);
      span.dataset.textEnd = String(end);
      span.textContent = text;
      layer.append(span);
    }
    return layer;
  }

  it('creates CSS Custom Highlights across grouped text spans', () => {
    class FakeHighlight {
      readonly ranges: Range[];

      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    const highlights = new Map<string, FakeHighlight>();
    vi.stubGlobal('Highlight', FakeHighlight);
    vi.stubGlobal('CSS', {highlights});

    applyFindHighlights(
      new Map([[0, layerWithText()]]),
      [{page: 0, start: 1, end: 4}],
      0,
    );

    expect(highlights.get('flowdoc-pdf-find')?.ranges).toHaveLength(1);
    expect(highlights.get('flowdoc-pdf-find')?.ranges[0]?.toString()).toBe(
      'ell',
    );
    expect(highlights.get('flowdoc-pdf-find-current')?.ranges).toHaveLength(1);
  });

  it('is a graceful no-op where the Custom Highlight API is unsupported', () => {
    vi.stubGlobal('CSS', undefined);
    vi.stubGlobal('Highlight', undefined);

    expect(() =>
      applyFindHighlights(
        new Map([[0, layerWithText()]]),
        [{page: 0, start: 0, end: 5}],
        0,
      ),
    ).not.toThrow();
  });
});
