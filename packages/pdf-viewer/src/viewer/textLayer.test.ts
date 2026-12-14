// @vitest-environment jsdom
import {afterEach, describe, expect, it} from 'vitest';
import type {PdfTextChar} from '../types';
import {
  buildTextSpans,
  logicalTextChars,
  readSelectionRange,
  renderTextSpans,
  type TextLayerViewport,
} from './textLayer';

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

const viewport: TextLayerViewport = {
  widthPt: 200,
  heightPt: 100,
  rotation: 0,
  cropBox: {x: 0, y: 0, w: 200, h: 100},
  scale: 2,
};

function character(
  unicode: number,
  overrides: Partial<PdfTextChar> = {},
): PdfTextChar {
  return {
    unicode,
    x: 10,
    y: 20,
    w: 6,
    h: 12,
    size: 12,
    dir: 0,
    ...overrides,
  };
}

describe('buildTextSpans', () => {
  it('builds positioned spans in reading order without HTML', () => {
    const spans = buildTextSpans(
      [{unicode: 65, x: 10, y: 20, w: 6, h: 12, size: 12, dir: 0}],
      viewport,
    );

    expect(spans[0]?.text).toBe('A');
    expect(spans[0]?.left).toBeGreaterThan(0);
    expect(spans[0]).toMatchObject({
      left: 20,
      top: 136,
      width: 12,
      height: 24,
      start: 0,
      end: 1,
      charIndex: 0,
    });
  });

  it('groups adjacent glyphs into lines while preserving reading order', () => {
    const spans = buildTextSpans(
      [
        character(65, {x: 10, y: 50}),
        character(66, {x: 16, y: 50}),
        character(67, {x: 10, y: 30}),
      ],
      {...viewport, scale: 1},
    );

    expect(spans.map((span) => span.text)).toEqual(['AB', 'C']);
    expect(spans.map((span) => [span.start, span.end])).toEqual([
      [0, 2],
      [2, 3],
    ]);
  });

  it('keeps RTL text in logical order instead of reversing it', () => {
    const spans = buildTextSpans(
      [
        character(0x05d0, {x: 30, dir: 180}),
        character(0x05d1, {x: 24, dir: 180}),
        character(0x05d2, {x: 18, dir: 180}),
      ],
      {...viewport, scale: 1},
    );

    expect(spans).toHaveLength(1);
    expect(spans[0]?.text).toBe('אבג');
    expect(spans[0]?.direction).toBe('rtl');
    expect(spans[0]?.left).toBe(18);
  });

  it.each([
    {rotation: 0, left: 10, top: 68, width: 6, height: 12},
    {rotation: 90, left: 20, top: 10, width: 12, height: 6},
    {rotation: 180, left: 184, top: 20, width: 6, height: 12},
    {rotation: 270, left: 68, top: 184, width: 12, height: 6},
  ])(
    'maps a CropBox-local glyph at $rotation degrees into the displayed page',
    ({rotation, left, top, width, height}) => {
      const [span] = buildTextSpans([character(65, {x: 110, y: 220})], {
        widthPt: rotation % 180 === 0 ? 200 : 100,
        heightPt: rotation % 180 === 0 ? 100 : 200,
        rotation,
        cropBox: {x: 100, y: 200, w: 200, h: 100},
        scale: 1,
      });

      expect(span).toMatchObject({left, top, width, height});
    },
  );
});

describe('logicalTextChars', () => {
  it('reorders visually ordered Arabic runs into logical reading order', () => {
    const chars = [
      character(0x646, {x: 10}), // ن
      character(0x635, {x: 16}), // ص
      character(0x20, {x: 22, w: 0, h: 0}), // space
      character(0x647, {x: 28}), // ه
      character(0x630, {x: 34}), // ذ
      character(0x627, {x: 40}), // ا
    ];

    const logical = logicalTextChars(chars);
    expect(logical.map((char) => char.unicode)).toEqual([
      0x647, 0x630, 0x627, 0x20, 0x646, 0x635,
    ]);
    expect(
      buildTextSpans(logical, {...viewport, scale: 1})
        .map((span) => span.text)
        .join(''),
    ).toBe('هذا نص');
  });

  it('restores a lam-alef ligature only when the glyph boxes coincide', () => {
    const chars = [
      character(0x644, {x: 10}), // ل
      character(0x627, {x: 10}), // ا same box: ligature, already logical
      character(0x20, {x: 16, w: 0, h: 0}),
      character(0x627, {x: 22}), // ا
      character(0x644, {x: 22}), // ل same box: visual pair to swap
    ];
    expect(logicalTextChars(chars).map((char) => char.unicode)).toEqual([
      0x644, 0x627, 0x20, 0x644, 0x627,
    ]);

    const article = [
      character(0x627, {x: 10, w: 1.1}), // ا
      character(0x644, {x: 16, w: 2.6}), // ل distinct box: keep
    ];
    expect(logicalTextChars(article).map((char) => char.unicode)).toEqual([
      0x627, 0x644,
    ]);
  });

  it('keeps LTR text and its physical line wraps byte-for-byte', () => {
    const chars = [
      character(0x61, {x: 10}),
      character(0x0d, {x: 16, w: 0, h: 0}),
      character(0x0a, {x: 16, w: 0, h: 0}),
      character(0x62, {x: 10, y: 60}),
    ];
    expect(
      buildTextSpans(logicalTextChars(chars), {...viewport, scale: 1})
        .map((span) => span.text)
        .join(''),
    ).toBe('a\r\nb');
  });

  it('collapses wrapped whitespace and restores spacing after punctuation', () => {
    const chars = [
      character(0x627, {x: 10}),
      character(0x644, {x: 16}),
      character(0x64a, {x: 22}),
      character(0x633, {x: 28}),
      character(0x627, {x: 34}),
      character(0x631, {x: 40}),
      character(0x2e, {x: 46, w: 1}),
      character(0x627, {x: 52}),
      character(0x644, {x: 58}),
      character(0x62c, {x: 64}),
      character(0x645, {x: 70}),
      character(0x644, {x: 76}),
      character(0x629, {x: 82}),
      character(0x20, {x: 88, w: 0, h: 0}),
      character(0x20, {x: 90, w: 0, h: 0}),
      character(0x639, {x: 96}),
      character(0x644, {x: 102}),
      character(0x649, {x: 108}),
    ];
    expect(
      buildTextSpans(logicalTextChars(chars), {...viewport, scale: 1})
        .map((span) => span.text)
        .join(''),
    ).toBe('على اليسار. الجملة');
  });

  it('leaves LTR lines in their extracted order', () => {
    const chars = [
      character(0x41, {x: 10}),
      character(0x42, {x: 16}),
      character(0x20, {x: 22, w: 0, h: 0}),
      character(0x43, {x: 28}),
    ];
    expect(logicalTextChars(chars).map((char) => char.unicode)).toEqual([
      0x41, 0x42, 0x20, 0x43,
    ]);
  });
});

describe('renderTextSpans', () => {
  it('uses textContent and exposes character offsets to the annotation layer', () => {
    const layer = document.createElement('div');
    const spans = buildTextSpans(
      [character(60), character(98, {x: 16}), character(62, {x: 22})],
      {...viewport, scale: 1},
    );

    renderTextSpans(layer, spans);

    const element = layer.querySelector<HTMLElement>('span');
    expect(layer.querySelector('b')).toBeNull();
    expect(element?.textContent).toBe('<b>');
    expect(element?.dataset.charIndex).toBe('0');
    expect(element?.dataset.charEnd).toBe('3');
    expect(element?.style.color).toBe('transparent');
    expect(element?.style.position).toBe('absolute');
    expect(element?.style.userSelect).toBe('text');
    expect(element?.style.pointerEvents).toBe('auto');
  });
});

function selectionFixture(text: string): {root: HTMLElement; textNode: Text} {
  const root = document.createElement('div');
  root.dataset.page = '3';
  const layer = document.createElement('div');
  const chars = Array.from(text).map((symbol, index) =>
    character(symbol.codePointAt(0)!, {x: 10 + index * 6}),
  );
  renderTextSpans(layer, buildTextSpans(chars, {...viewport, scale: 1}));
  root.append(layer);
  document.body.append(root);
  const textNode = layer.querySelector('span')?.firstChild;
  if (!(textNode instanceof Text)) throw new Error('text span was not mounted');
  return {root, textNode};
}

describe('readSelectionRange', () => {
  it('maps a partial native selection inside a grouped run to PDF characters', () => {
    const {root, textNode} = selectionFixture('Hello');
    expect(readSelectionRange(root)).toBeNull();
    const range = document.createRange();
    range.setStart(textNode, 1);
    range.setEnd(textNode, 4);
    const selection = document.getSelection()!;
    selection.addRange(range);

    expect(readSelectionRange(root)).toEqual({page: 2, start: 1, end: 4});
  });

  it('counts Unicode code points rather than UTF-16 units in selection offsets', () => {
    const {root, textNode} = selectionFixture('A😀B');
    const range = document.createRange();
    range.setStart(textNode, 3);
    range.setEnd(textNode, 4);
    document.getSelection()!.addRange(range);

    expect(readSelectionRange(root)).toEqual({page: 2, start: 2, end: 3});
  });
});
