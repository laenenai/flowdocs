import {describe, expect, it} from 'vitest';
import type {PdfPageInfo, PdfTextChar} from '../types';
import {buildSelectionQuads, pdfRectToViewport, type PdfViewport} from './selection';

const page: PdfPageInfo = {
  widthPt: 300,
  heightPt: 200,
  rotation: 0,
  cropBox: {x: 100, y: 200, w: 300, h: 200},
  mediaBox: {x: 100, y: 200, w: 300, h: 200},
  userUnit: 1,
};

const viewport: PdfViewport = {
  scale: 2,
  offsetX: 7,
  offsetY: -3,
  rotation: 0,
};

function character(
  unicode: number,
  overrides: Partial<PdfTextChar> = {},
): PdfTextChar {
  return {
    unicode,
    x: 110,
    y: 360,
    w: 10,
    h: 10,
    size: 10,
    dir: 0,
    ...overrides,
  };
}

describe('buildSelectionQuads', () => {
  it('keeps selected lines and columns separate instead of making one bounding rect', () => {
    const chars = [
      character(65),
      character(66, {x: 120}),
      character(67, {x: 210}),
      character(68, {x: 220}),
      character(69, {y: 330}),
      character(70, {x: 120, y: 330}),
      character(71, {x: 210, y: 330}),
      character(72, {x: 220, y: 330}),
    ];

    const quads = buildSelectionQuads({
      chars,
      start: 1,
      end: 6,
      page,
      viewport,
    });

    expect(quads).toEqual([
      {x: 20, y: 160, w: 10, h: 10},
      {x: 110, y: 160, w: 20, h: 10},
      {x: 10, y: 130, w: 20, h: 10},
    ]);
    expect(pdfRectToViewport(quads[0]!, page, viewport)).toEqual({
      left: 47,
      top: 57,
      width: 20,
      height: 20,
    });
  });

  it('covers only the selected characters in a partial run', () => {
    const chars = Array.from('Hello').map((symbol, index) =>
      character(symbol.codePointAt(0)!, {
        x: 110 + index * 5,
        y: 220,
        w: 5,
      }),
    );

    expect(
      buildSelectionQuads({chars, start: 1, end: 4, page, viewport}),
    ).toEqual([{x: 15, y: 20, w: 15, h: 10}]);
  });

  it.each([
    {
      rotation: 90,
      css: {left: 47, top: 17, width: 24, height: 12},
    },
    {
      rotation: 180,
      css: {left: 375, top: 37, width: 12, height: 24},
    },
    {
      rotation: 270,
      css: {left: 143, top: 365, width: 24, height: 12},
    },
  ])(
    'inverts the text-layer transform at $rotation degrees and round-trips it',
    ({rotation, css}) => {
      const rotatedPage: PdfPageInfo = {
        ...page,
        widthPt: 100,
        heightPt: 200,
        rotation,
        cropBox: {x: 100, y: 200, w: 200, h: 100},
        mediaBox: {x: 100, y: 200, w: 200, h: 100},
      };
      const rotatedViewport = {...viewport, rotation};
      const chars = [character(65, {y: 220, w: 6, h: 12})];

      const quads = buildSelectionQuads({
        chars,
        start: 0,
        end: 1,
        page: rotatedPage,
        viewport: rotatedViewport,
      });

      expect(quads).toEqual([{x: 10, y: 20, w: 6, h: 12}]);
      expect(pdfRectToViewport(quads[0]!, rotatedPage, rotatedViewport)).toEqual(
        css,
      );
    },
  );

  it('bounds an RTL run in visual space without reversing logical indices', () => {
    const chars = [
      character(0x05d0, {x: 130, y: 220, w: 6, h: 12, dir: 180}),
      character(0x05d1, {x: 124, y: 220, w: 6, h: 12, dir: 180}),
      character(0x05d2, {x: 118, y: 220, w: 6, h: 12, dir: 180}),
    ];

    expect(
      buildSelectionQuads({chars, start: 0, end: 3, page, viewport}),
    ).toEqual([{x: 18, y: 20, w: 18, h: 12}]);
  });

  it('drops zero-area quads emitted for spaces and line separators', () => {
    expect(
      buildSelectionQuads({
        chars: [character(0x20, {w: 0, h: 0})],
        start: 0,
        end: 1,
        page,
        viewport,
      }),
    ).toEqual([]);

    const quads = buildSelectionQuads({
      chars: [
        character(65, {x: 110, w: 10, h: 10}),
        character(0x20, {x: 120, w: 0, h: 0}),
        character(66, {x: 125, w: 10, h: 10}),
      ],
      start: 0,
      end: 3,
      page,
      viewport,
    });
    // The zero-width space joins its neighbours on one line, so the run is one
    // quad that spans the visual gap instead of emitting an empty quad.
    expect(quads).toHaveLength(1);
    expect(quads[0]).toMatchObject({x: 10, y: 160, w: 25, h: 10});
  });

  it('returns no quads for an empty or out-of-range selection', () => {
    expect(buildSelectionQuads({chars: [], start: 0, end: 0, page, viewport})).toEqual(
      [],
    );
    expect(
      buildSelectionQuads({
        chars: [character(65)],
        start: 4,
        end: 8,
        page,
        viewport,
      }),
    ).toEqual([]);
  });
});
