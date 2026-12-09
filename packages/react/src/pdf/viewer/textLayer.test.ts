// @vitest-environment jsdom
import {afterEach, describe, expect, it} from 'vitest';
import type {PdfTextChar} from '../types';
import {
  buildTextSpans,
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
