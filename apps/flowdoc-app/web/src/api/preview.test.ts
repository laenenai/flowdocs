// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSectionPreview, rewriteAssetUrls } from './preview';

const CONTENT_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '22222222-2222-4222-8222-222222222222';

describe('section preview client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads markdown and retries a 429 once', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'TooManyRequests' }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ markdown: '# Hello' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

    const pending = loadSectionPreview(CONTENT_ID);
    await vi.advanceTimersByTimeAsync(1300);
    await expect(pending).resolves.toBe('# Hello');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `/api/documents/${CONTENT_ID}/markdown`,
    );
  });

  it('rewrites internal asset URLs to authenticated document asset URLs', () => {
    expect(
      rewriteAssetUrls(`![alt](asset:${ASSET_ID}) and ![x](https://example.com/x.png)`, CONTENT_ID),
    ).toBe(
      `![alt](/api/documents/${CONTENT_ID}/assets/${ASSET_ID}) and ![x](https://example.com/x.png)`,
    );
  });
});
