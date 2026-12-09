import { ApiError, apiRequest } from './client';

/** Retry schedule for the expensive preview endpoint. The server refills one
 * request per second, so each wait is long enough for the next token. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const ASSET_PATTERN = /asset:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g;

/** Rewrites the server's internal `asset:<uuid>` image URLs to same-origin
 * authenticated asset URLs the browser can load. */
export function rewriteAssetUrls(markdown: string, contentDocumentId: string): string {
  return markdown.replace(
    ASSET_PATTERN,
    (_match, assetId: string) =>
      `/api/documents/${encodeURIComponent(contentDocumentId)}/assets/${assetId}`,
  );
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

/**
 * One preview request at a time. The markdown endpoint opens a live
 * collaboration room and has a 10-deep, 1-per-second budget; a page that
 * mounts several previews must not fire them as a burst. Health is restored by
 * the 429 backoff below, and this queue prevents the retries from competing.
 */
let previewTail: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = previewTail.then(task, task);
  previewTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function fetchPreview(
  contentDocumentId: string,
  signal?: AbortSignal,
): Promise<string> {
  const path = `/api/documents/${encodeURIComponent(contentDocumentId)}/markdown`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const payload = await apiRequest<{ markdown?: string }>(path, { signal });
      return payload?.markdown ?? '';
    } catch (error) {
      const delay = RETRY_DELAYS_MS[attempt];
      if (
        delay === undefined ||
        !(error instanceof ApiError) ||
        error.status !== 429 ||
        signal?.aborted === true
      ) {
        throw error;
      }
      await wait(delay, signal);
    }
  }
}

/** Loads one section's Markdown preview through the BFF. Requests are
 * serialized across the page and a 429 backs off (1s, 2s, 4s) before the
 * error surfaces. */
export async function loadSectionPreview(
  contentDocumentId: string,
  signal?: AbortSignal,
): Promise<string> {
  return enqueue(() => fetchPreview(contentDocumentId, signal));
}
