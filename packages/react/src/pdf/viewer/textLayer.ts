import type {
  PdfPageInfo,
  PdfRect,
  PdfTextChar,
  PdfTextSelection,
} from '../types';

/** Page geometry plus the CSS-pixel scale used by the containing page. */
export type TextLayerViewport = Pick<
  PdfPageInfo,
  'widthPt' | 'heightPt' | 'rotation'
> & {
  cropBox: PdfRect;
  /** CSS pixels per PDF point. The viewer's Camera owns gesture zoom. */
  scale?: number;
};

/** A readable run of PDFium characters in logical reading order. */
export type TextSpan = {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
  direction: 'ltr' | 'rtl';
  /** UTF-16 offsets in the page's joined text index. */
  start: number;
  end: number;
  /** PDFium character offsets exposed for the later annotation layer. */
  charIndex: number;
  charEnd: number;
};

type TextDirection = TextSpan['direction'];

type PositionedCharacter = {
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
  fontSize: number;
  direction: TextDirection;
  start: number;
  end: number;
  charIndex: number;
};

type SpanAccumulator = PositionedCharacter & {charEnd: number};

function normalizedRotation(rotation: number): 0 | 90 | 180 | 270 {
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized === 90 || normalized === 180 || normalized === 270
    ? normalized
    : 0;
}

function characterDirection(char: PdfTextChar): TextDirection {
  const alternate = char as PdfTextChar & {
    direction?: 'ltr' | 'rtl' | number;
  };
  return alternate.direction === 'rtl' ||
    alternate.direction === 2 ||
    char.dir === 180
    ? 'rtl'
    : 'ltr';
}

/**
 * Maps a PDFium box from document-space, bottom-left-origin points onto the
 * same CropBox-local, post-rotation page grid used by renderTile. No CropBox
 * origin is added back: the page element and every canvas tile start at 0,0.
 */
function positionCharacter(
  char: PdfTextChar,
  viewport: TextLayerViewport,
  start: number,
  charIndex: number,
): PositionedCharacter {
  const scale = viewport.scale ?? 1;
  const x = char.x - viewport.cropBox.x;
  const y = char.y - viewport.cropBox.y;
  const pageWidth = viewport.cropBox.w;
  const pageHeight = viewport.cropBox.h;
  let left: number;
  let top: number;
  let width: number;
  let height: number;

  switch (normalizedRotation(viewport.rotation)) {
    case 90:
      left = y;
      top = x;
      width = char.h;
      height = char.w;
      break;
    case 180:
      left = pageWidth - x - char.w;
      top = y;
      width = char.w;
      height = char.h;
      break;
    case 270:
      left = pageHeight - y - char.h;
      top = pageWidth - x - char.w;
      width = char.h;
      height = char.w;
      break;
    default:
      left = x;
      top = pageHeight - y - char.h;
      width = char.w;
      height = char.h;
  }

  const text = String.fromCodePoint(char.unicode);
  return {
    text,
    left: left * scale,
    top: top * scale,
    width: width * scale,
    height: height * scale,
    right: (left + width) * scale,
    bottom: (top + height) * scale,
    fontSize: char.size * scale,
    direction: characterDirection(char),
    start,
    end: start + text.length,
    charIndex,
  };
}

function belongsToLine(
  span: SpanAccumulator,
  next: PositionedCharacter,
): boolean {
  if (span.direction !== next.direction) return false;
  const verticalOverlap =
    Math.min(span.bottom, next.bottom) - Math.max(span.top, next.top);
  if (verticalOverlap <= 0) return false;
  const horizontalGap =
    Math.max(span.left, next.left) - Math.min(span.right, next.right);
  return horizontalGap <= Math.max(2, Math.min(span.height, next.height) * 1.5);
}

function appendCharacter(
  span: SpanAccumulator,
  next: PositionedCharacter,
): void {
  span.text += next.text;
  span.left = Math.min(span.left, next.left);
  span.top = Math.min(span.top, next.top);
  span.right = Math.max(span.right, next.right);
  span.bottom = Math.max(span.bottom, next.bottom);
  span.width = span.right - span.left;
  span.height = span.bottom - span.top;
  span.end = next.end;
  span.charEnd = next.charIndex + 1;
}

/** Groups PDFium's reading-order characters without sorting or bidi reversal. */
export function buildTextSpans(
  chars: PdfTextChar[],
  viewport: TextLayerViewport,
): TextSpan[] {
  const spans: SpanAccumulator[] = [];
  let textOffset = 0;
  for (const [charIndex, char] of chars.entries()) {
    const next = positionCharacter(char, viewport, textOffset, charIndex);
    textOffset = next.end;
    const previous = spans.at(-1);
    if (previous !== undefined && belongsToLine(previous, next)) {
      appendCharacter(previous, next);
    } else {
      spans.push({...next, charEnd: charIndex + 1});
    }
  }
  return spans.map(({right: _right, bottom: _bottom, ...span}) => span);
}

/** Mounts transparent selectable spans; PDF text only ever enters textContent. */
export function renderTextSpans(
  layer: HTMLElement,
  spans: TextSpan[],
): void {
  const elements = spans.map((span) => {
    const element = layer.ownerDocument.createElement('span');
    element.dataset.pdfTextSpan = '';
    element.dataset.textStart = String(span.start);
    element.dataset.textEnd = String(span.end);
    element.dataset.charIndex = String(span.charIndex);
    element.dataset.charEnd = String(span.charEnd);
    element.style.position = 'absolute';
    element.style.left = `${span.left}px`;
    element.style.top = `${span.top}px`;
    element.style.width = `${span.width}px`;
    element.style.height = `${span.height}px`;
    element.style.fontSize = `${span.fontSize}px`;
    element.style.lineHeight = `${span.height}px`;
    element.style.whiteSpace = 'pre';
    element.style.color = 'transparent';
    element.style.direction = span.direction;
    element.style.unicodeBidi = 'plaintext';
    element.style.userSelect = 'text';
    element.style.pointerEvents = 'auto';
    element.textContent = span.text;
    return element;
  });
  layer.replaceChildren(...elements);
}

type SelectionBoundary = PdfTextSelection;

function selectionBoundary(
  root: HTMLElement,
  node: Node,
  offset: number,
): SelectionBoundary | null {
  if (!root.contains(node)) return null;
  const element =
    node.nodeType === 1 ? (node as HTMLElement) : node.parentElement;
  const span = element?.closest<HTMLElement>(
    '[data-char-index][data-char-end]',
  );
  if (span == null || !root.contains(span)) return null;
  const pageElement = span.closest<HTMLElement>('[data-page]');
  const page = Number(pageElement?.dataset.page) - 1;
  const charIndex = Number(span.dataset.charIndex);
  const charEnd = Number(span.dataset.charEnd);
  if (
    pageElement === null ||
    !root.contains(pageElement) ||
    !Number.isInteger(page) ||
    page < 0 ||
    !Number.isInteger(charIndex) ||
    !Number.isInteger(charEnd)
  ) {
    return null;
  }

  let characterOffset: number;
  if (node.nodeType === 3) {
    const selectedPrefix = node.textContent?.slice(0, offset) ?? '';
    characterOffset = charIndex + Array.from(selectedPrefix).length;
  } else if (node === span) {
    characterOffset = offset === 0 ? charIndex : charEnd;
  } else {
    return null;
  }
  return {
    page,
    start: characterOffset,
    end: characterOffset,
  };
}

/** Reads native DOM selection as PDFium character offsets without annotations. */
export function readSelectionRange(
  root: HTMLElement,
): PdfTextSelection | null {
  const selection = root.ownerDocument.getSelection();
  if (
    selection === null ||
    selection.isCollapsed ||
    selection.rangeCount === 0
  ) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const start = selectionBoundary(
    root,
    range.startContainer,
    range.startOffset,
  );
  const end = selectionBoundary(root, range.endContainer, range.endOffset);
  if (start === null || end === null || start.page !== end.page) return null;
  const characterStart = start.start;
  const characterEnd = end.end;
  if (characterStart === characterEnd) return null;
  return {page: start.page, start: characterStart, end: characterEnd};
}
