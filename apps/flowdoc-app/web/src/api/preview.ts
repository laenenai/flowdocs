import { ApiError, apiRequest } from './client';

const RETRY_DELAY_MS = 1200;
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

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Loads one section's Markdown preview through the BFF. A 429 is retried
 * once after the server's one-second refill; other failures surface. */
export async function loadSectionPreview(
  contentDocumentId: string,
  signal?: AbortSignal,
): Promise<string> {
  const path = `/api/documents/${encodeURIComponent(contentDocumentId)}/markdown`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const payload = await apiRequest<{ markdown?: string }>(path, { signal });
      return payload?.markdown ?? '';
    } catch (error) {
      if (
        attempt === 0 &&
        error instanceof ApiError &&
        error.status === 429 &&
        signal?.aborted !== true
      ) {
        await wait(RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
}
