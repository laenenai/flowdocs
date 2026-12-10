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

const LAM = 0x644;
const ALEF_FORMS = new Set([0x622, 0x623, 0x625, 0x627]);

/**
 * Some fonts encode a lam-alef ligature as two characters that share one glyph
 * box, emitted alef-first (visual order). The definite article's alef and lam
 * occupy different boxes, so identical boxes identify the ligature and let us
 * restore the logical lam-alef order without guessing from the word.
 */
function repairLamAlef(chars: PdfTextChar[]): PdfTextChar[] {
  const repaired = [...chars];
  for (let index = 0; index + 1 < repaired.length; index += 1) {
    const alef = repaired[index]!;
    const lam = repaired[index + 1]!;
    if (
      ALEF_FORMS.has(alef.unicode) &&
      lam.unicode === LAM &&
      alef.w > 0 &&
      lam.w > 0 &&
      Math.abs(alef.x - lam.x) < 0.01 &&
      Math.abs(alef.w - lam.w) < 0.01 &&
      Math.abs(alef.y - lam.y) < 0.01 &&
      Math.abs(alef.h - lam.h) < 0.01
    ) {
      repaired[index] = lam;
      repaired[index + 1] = alef;
      index += 1;
    }
  }
  return repaired;
}

const RTL_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0590, 0x05ff], // Hebrew
  [0x0600, 0x06ff], // Arabic
  [0x0700, 0x074f], // Syriac
  [0x0750, 0x077f], // Arabic Supplement
  [0x0780, 0x07bf], // Thaana
  [0x07c0, 0x07ff], // NKo
  [0x0800, 0x083f], // Samaritan
  [0x0840, 0x085f], // Mandaic
  [0x08a0, 0x08ff], // Arabic Extended-A
  [0xfb1d, 0xfdff], // Hebrew/Arabic presentation forms
  [0xfe70, 0xfeff], // Arabic presentation forms-B
];

function isRtlCodePoint(unicode: number): boolean {
  return RTL_RANGES.some(([start, end]) => unicode >= start && unicode <= end);
}

function isStrongLetter(unicode: number): boolean {
  if (!Number.isInteger(unicode) || unicode < 0 || unicode > 0x10ffff) {
    return false;
  }
  return /\p{L}/u.test(String.fromCodePoint(unicode));
}

/**
 * PDFium returns many RTL lines in visual left-to-right order (words and
 * punctuation), while each shaped word keeps its logical character order. The
 * browser selection, clipboard, find index, and comment quote all need the
 * logical order, so reverse the runs of an RTL line by their position.
 */
export function logicalTextChars(chars: PdfTextChar[]): PdfTextChar[] {
  if (chars.length === 0) return chars;
  chars = repairLamAlef(chars);

  type Line = {
    chars: PdfTextChar[];
    breaks: PdfTextChar[];
    top: number;
    bottom: number;
    size: number;
  };
  const lines: Line[] = [];
  let currentLine: Line | undefined;
  for (const char of chars) {
    // Break characters carry no glyph box and would create phantom lines. Keep
    // them attached to the content line they follow so LTR extraction can
    // preserve its exact CR/LF sequence.
    if (char.unicode === 0x0d || char.unicode === 0x0a) {
      currentLine?.breaks.push(char);
      continue;
    }
    const top = char.y;
    const bottom = char.y + char.h;
    const center = (top + bottom) / 2;
    const size = Math.max(1, char.size || char.h || 0);
    let line: Line | undefined;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const candidate = lines[index]!;
      const tolerance = Math.max(size, candidate.size) * 0.6;
      if (
        center >= candidate.top - tolerance &&
        center <= candidate.bottom + tolerance
      ) {
        line = candidate;
        break;
      }
    }
    if (line === undefined) {
      line = {chars: [char], breaks: [], top, bottom, size};
      lines.push(line);
    } else {
      line.chars.push(char);
      line.top = Math.min(line.top, top);
      line.bottom = Math.max(line.bottom, bottom);
      line.size = Math.max(line.size, size);
    }
    currentLine = line;
  }

  const isWhitespace = (unicode: number): boolean =>
    unicode === 0x09 ||
    unicode === 0x0a ||
    unicode === 0x0d ||
    unicode === 0x20 ||
    unicode === 0xa0 ||
    unicode === 0x2028 ||
    unicode === 0x2029;

  const logical: PdfTextChar[] = [];
  for (const [lineIndex, line] of lines.entries()) {
    let rtlCount = 0;
    let ltrCount = 0;
    let rightmost: {x: number; rtl: boolean} | null = null;
    for (const char of line.chars) {
      const rtl = isRtlCodePoint(char.unicode);
      if (rtl) {
        rtlCount += 1;
      } else if (isStrongLetter(char.unicode)) {
        ltrCount += 1;
      }
      if (rtl || isStrongLetter(char.unicode)) {
        if (rightmost === null || char.x > rightmost.x) {
          rightmost = {x: char.x, rtl};
        }
      }
    }
    const rtlLine =
      rtlCount > ltrCount ||
      (rtlCount === ltrCount && rtlCount > 0 && rightmost?.rtl === true);

    // LTR extraction already arrives in reading order. Leave it byte-for-byte
    // untouched so physical line wraps keep their CR/LF characters for the
    // native selection/clipboard contract.
    if (!rtlLine) {
      logical.push(...line.chars, ...line.breaks);
      continue;
    }

    const runs: PdfTextChar[][] = [];
    let run: PdfTextChar[] = [];
    for (const char of line.chars) {
      if (char.unicode === 0x0d || char.unicode === 0x0a) {
        continue;
      }
      if (isWhitespace(char.unicode)) {
        if (run.length > 0) runs.push(run);
        runs.push([char]);
        run = [];
        continue;
      }
      const previous = run.at(-1);
      if (previous !== undefined) {
        const gap =
          Math.max(char.x, previous.x) -
          Math.min(char.x + char.w, previous.x + previous.w);
        if (gap > Math.max(2, char.size * 0.8)) {
          runs.push(run);
          run = [];
        }
      }
      run.push(char);
    }
    if (run.length > 0) runs.push(run);

    // PDFium emits RTL lines in visual order, and content-stream order can
    // disagree with the glyph positions (for example, a wrapped line's period).
    // Order runs by their right edge, keeping the internal order of each shaped
    // word and embedded Latin/digit run.
    runs.sort((left, right) => {
      const rightEdge = Math.max(...left.map((char) => char.x + char.w));
      const otherRight = Math.max(...right.map((char) => char.x + char.w));
      if (rightEdge !== otherRight) return otherRight - rightEdge;
      const leftSpace = isWhitespace(left[0]!.unicode);
      const rightSpace = isWhitespace(right[0]!.unicode);
      return leftSpace === rightSpace ? 0 : leftSpace ? -1 : 1;
    });
    const lineOutput: PdfTextChar[] = [];
    for (let index = 0; index < runs.length; index += 1) {
      const run = runs[index]!;
      const first = run[0]!;
      if (isWhitespace(first.unicode)) {
        const next = runs[index + 1]?.[0];
        // Arabic punctuation sits against the preceding word; a visual space
        // emitted before "." or "،" would otherwise survive into the quote.
        if (
          lineOutput.length === 0 ||
          next === undefined ||
          /^[.,!?;:،؛؟)\]}»…]$/u.test(String.fromCodePoint(next.unicode))
        ) {
          continue;
        }
      }
      lineOutput.push(...run);
    }

    // Normalize only the reordered RTL line: one space between words, no
    // space before punctuation, and a space after a sentence mark.
    const punctuation = /^[.,!?;:،؛؟…]$/u;
    const normalizedLine: PdfTextChar[] = [];
    for (const char of lineOutput) {
      if (isWhitespace(char.unicode)) {
        if (
          normalizedLine.length === 0 ||
          isWhitespace(normalizedLine.at(-1)!.unicode)
        ) {
          continue;
        }
        // Keep the baseline; zero width keeps the space out of selection quads.
        normalizedLine.push({...char, unicode: 0x20, w: 0});
        continue;
      }
      if (punctuation.test(String.fromCodePoint(char.unicode))) {
        while (
          normalizedLine.length > 0 &&
          isWhitespace(normalizedLine.at(-1)!.unicode)
        ) {
          normalizedLine.pop();
        }
        normalizedLine.push(char);
        continue;
      }
      const previous = normalizedLine.at(-1);
      if (
        previous !== undefined &&
        punctuation.test(String.fromCodePoint(previous.unicode)) &&
        isStrongLetter(char.unicode)
      ) {
        normalizedLine.push({...previous, unicode: 0x20, w: 0});
      }
      normalizedLine.push(char);
    }
    while (
      normalizedLine.length > 0 &&
      isWhitespace(normalizedLine.at(-1)!.unicode)
    ) {
      normalizedLine.pop();
    }
    logical.push(...normalizedLine, ...line.breaks);
    if (
      lineIndex < lines.length - 1 &&
      normalizedLine.length > 0 &&
      line.breaks.length === 0
    ) {
      const anchor = normalizedLine.at(-1)!;
      // Separate wrapped RTL lines when the extractor supplied no break chars.
      logical.push({...anchor, unicode: 0x0a, w: 0});
    }
  }
  return logical;
}

function characterDirection(char: PdfTextChar): TextDirection {
  return isRtlCodePoint(char.unicode) ? 'rtl' : 'ltr';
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
  // Physical line breaks stay in their own zero-width spans. Keeping them out
  // of the neighbouring text node preserves the browser's native line
  // selection contract while the joined layer text still contains CR/LF.
  if (next.text === '\r' || next.text === '\n') return false;
  // Any other zero-width separator has no line of its own; attach it to the
  // preceding run so text extraction and selection keep one logical sequence.
  if (next.width === 0) return true;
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
