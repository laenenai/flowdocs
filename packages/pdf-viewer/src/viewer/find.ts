export type FindMatch = {
  /** Zero-based page index. */
  page: number;
  /** UTF-16 start (inclusive) and end (exclusive) in that page's text. */
  start: number;
  end: number;
};

type HighlightRegistry = {
  set(name: string, highlight: unknown): unknown;
  delete(name: string): unknown;
};

type HighlightConstructor = new (...ranges: Range[]) => unknown;

export const PDF_FIND_HIGHLIGHT = 'flowdoc-pdf-find';
export const PDF_FIND_CURRENT_HIGHLIGHT = 'flowdoc-pdf-find-current';

type FoldedText = {
  text: string;
  startOffsets: number[];
  endOffsets: number[];
};

/** Folds the whole string and tracks original offsets through per-symbol folds. */
function foldText(text: string): FoldedText {
  const wholeStringFold = text.toLowerCase();
  let fallbackFold = '';
  const startOffsets: number[] = [];
  const endOffsets: number[] = [];
  let originalOffset = 0;
  for (const symbol of text) {
    const originalEnd = originalOffset + symbol.length;
    const foldedSymbol = symbol.toLowerCase();
    fallbackFold += foldedSymbol;
    for (let index = 0; index < foldedSymbol.length; index += 1) {
      // Some folded symbols (İ -> i + combining dot) have multiple units.
      startOffsets.push(originalOffset);
      endOffsets.push(originalEnd);
    }
    originalOffset = originalEnd;
  }
  // Whole-string folding preserves context such as Greek final sigma. If its
  // length differs, per-symbol offsets cannot safely align, so use the fallback.
  const foldedText =
    wholeStringFold.length === fallbackFold.length
      ? wholeStringFold
      : fallbackFold;
  return {
    text: foldedText.replaceAll('ς', 'σ'),
    startOffsets,
    endOffsets,
  };
}

/** Case-insensitive, non-overlapping literal search in page reading order. */
export function findMatches(pages: string[], query: string): FindMatch[] {
  if (query.length === 0) return [];
  const needle = query.toLowerCase().replaceAll('ς', 'σ');
  if (needle.length === 0) return [];
  const matches: FindMatch[] = [];
  for (const [page, text] of pages.entries()) {
    const haystack = foldText(text);
    let start = haystack.text.indexOf(needle);
    while (start !== -1) {
      const end = start + needle.length;
      matches.push({
        page,
        start: haystack.startOffsets[start] ?? text.length,
        end: haystack.endOffsets[end - 1] ?? text.length,
      });
      start = haystack.text.indexOf(needle, end);
    }
  }
  return matches;
}

function rangeForMatch(
  layer: HTMLElement,
  match: FindMatch,
): globalThis.Range | null {
  const range = layer.ownerDocument.createRange();
  let started = false;
  const spans = layer.querySelectorAll<HTMLElement>(
    '[data-text-start][data-text-end]',
  );
  for (const span of spans) {
    const text = span.firstChild;
    if (text?.nodeType !== 3) continue;
    const start = Number(span.dataset.textStart);
    const end = Number(span.dataset.textEnd);
    if (!started && match.start >= start && match.start <= end) {
      range.setStart(
        text,
        Math.max(0, Math.min(match.start - start, text.textContent?.length ?? 0)),
      );
      started = true;
    }
    if (started && match.end >= start && match.end <= end) {
      range.setEnd(
        text,
        Math.max(0, Math.min(match.end - start, text.textContent?.length ?? 0)),
      );
      return range;
    }
  }
  return null;
}

/**
 * Highlights mounted matches only; navigation mounts a page before reapplying.
 * Browsers without CSS Custom Highlights retain working find and selection.
 */
export function applyFindHighlights(
  layers: ReadonlyMap<number, HTMLElement>,
  matches: FindMatch[],
  activeMatch: number,
): void {
  const css = (globalThis as {CSS?: {highlights?: HighlightRegistry}}).CSS;
  const registry = css?.highlights;
  const Highlight = (globalThis as {Highlight?: HighlightConstructor})
    .Highlight;
  registry?.delete(PDF_FIND_HIGHLIGHT);
  registry?.delete(PDF_FIND_CURRENT_HIGHLIGHT);
  if (registry === undefined || Highlight === undefined) return;

  const ranges = matches.map((match) => {
    const layer = layers.get(match.page);
    return layer === undefined ? null : rangeForMatch(layer, match);
  });
  const mounted = ranges.filter((range): range is Range => range !== null);
  if (mounted.length > 0) {
    registry.set(PDF_FIND_HIGHLIGHT, new Highlight(...mounted));
  }
  const current = ranges[activeMatch];
  if (current != null) {
    registry.set(PDF_FIND_CURRENT_HIGHLIGHT, new Highlight(current));
  }
}
