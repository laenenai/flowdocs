import {INPUT_BUDGETS, normalizedUtf8Bytes} from './input-budgets.js';
import {HttpError} from './types.js';

/**
 * Server-side document search is bounded by the same declared budgets as the
 * client find surface: a normalized 512-byte query, a 2 MiB scan, a 1 MiB
 * result, and a two-second work budget.
 *
 * The response shape stays `{matches: BlockSummary[]}` and the existing
 * 100-match cap is retained. When the projected result would exceed 1 MiB we
 * truncate at the last whole match (so every returned match is intact); a
 * single match that cannot fit is rejected with a closed error instead of
 * returning a misleading empty result.
 */
export const SEARCH_RESULT_CAP = 100;

export type SearchBlock = {text: string};

export type SearchBudgetOptions = {
  signal?: AbortSignal;
  /** Test seam: monotonic clock in milliseconds. */
  now?: () => number;
  /** Test seam: overrides the declared two-second budget. */
  budgetMs?: number;
  /** Yield to the event loop after this many scanned bytes. */
  yieldEveryBytes?: number;
};

const EMPTY_RESULT_BYTES = Buffer.byteLength(JSON.stringify({matches: []}), 'utf8');

function cancelled(): HttpError {
  return new HttpError(499, 'Search cancelled', 'SearchCancelled');
}

/** Trims and enforces the declared normalized 512-byte query budget. */
export function boundedSearchQuery(value: unknown): string {
  const query = typeof value === 'string' ? value.trim() : '';
  if (query === '') {
    throw new HttpError(
      400,
      'Search query must contain at least 1 character',
      'SearchQueryInvalid',
    );
  }
  if (normalizedUtf8Bytes(query) > INPUT_BUDGETS.queryBytes) {
    throw new HttpError(
      413,
      `Search query exceeds its ${INPUT_BUDGETS.queryBytes}-byte budget`,
      'SearchQueryTooLarge',
    );
  }
  return query;
}

/**
 * Scans blocks cooperatively. The scan is bounded in bytes, the result in
 * projected JSON bytes, and elapsed work in wall-clock milliseconds. The loop
 * checks the deadline and cancellation before each block and yields to the
 * event loop after every `yieldEveryBytes` so a large but legal scan never
 * monopolizes the process.
 */
export async function boundedDocumentSearch<T extends SearchBlock>(
  blocks: readonly T[],
  query: string,
  options: SearchBudgetOptions = {},
): Promise<T[]> {
  const now = options.now ?? (() => performance.now());
  const deadline = now() + (options.budgetMs ?? INPUT_BUDGETS.workMs);
  const yieldEveryBytes = Math.max(1, options.yieldEveryBytes ?? 256 * 1024);
  const needle = query.toLocaleLowerCase();
  const matches: T[] = [];
  let scannedBytes = 0;
  let bytesSinceYield = 0;
  let projectedBytes = EMPTY_RESULT_BYTES;

  const checkStopped = (): void => {
    if (options.signal?.aborted === true) throw cancelled();
    if (now() > deadline) {
      throw new HttpError(
        503,
        `Search exceeded its ${INPUT_BUDGETS.workMs / 1000}-second work budget`,
        'SearchTimeout',
      );
    }
  };

  for (const block of blocks) {
    checkStopped();
    const blockBytes = Buffer.byteLength(block.text, 'utf8');
    scannedBytes += blockBytes;
    if (scannedBytes > INPUT_BUDGETS.scanBytes) {
      throw new HttpError(
        413,
        `Search scan exceeds its ${INPUT_BUDGETS.scanBytes}-byte budget`,
        'SearchScanTooLarge',
      );
    }
    if (block.text.toLocaleLowerCase().includes(needle)) {
      if (matches.length >= SEARCH_RESULT_CAP) break;
      const commaBytes = matches.length === 0 ? 0 : 1;
      const blockBytesInResult = Buffer.byteLength(JSON.stringify(block), 'utf8') + commaBytes;
      if (projectedBytes + blockBytesInResult > INPUT_BUDGETS.resultBytes) {
        if (matches.length === 0) {
          throw new HttpError(
            413,
            `Search result exceeds its ${INPUT_BUDGETS.resultBytes}-byte budget`,
            'SearchResultTooLarge',
          );
        }
        break;
      }
      matches.push(block);
      projectedBytes += blockBytesInResult;
    }
    bytesSinceYield += blockBytes;
    if (bytesSinceYield >= yieldEveryBytes) {
      bytesSinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
      checkStopped();
    }
  }

  checkStopped();
  return matches;
}
