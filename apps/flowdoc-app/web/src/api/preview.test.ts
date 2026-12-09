// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadSectionPreview, rewriteAssetUrls } from './preview';

const CONTENT_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '22222222-2222-4222-8222-222222222222';

function ok(markdown: string): Response {
  return new Response(JSON.stringify({ markdown }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function tooMany(): Response {
  return new Response(JSON.stringify({ error: 'TooManyRequests' }), {
    status: 429,
    headers: { 'content-type': 'application/json' },
  });
}

describe('section preview client', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads markdown and backs off through a 429', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValueOnce(tooMany()).mockResolvedValueOnce(ok('# Hello'));

    const pending = loadSectionPreview(CONTENT_ID);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBe('# Hello');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `/api/documents/${CONTENT_ID}/markdown`,
    );
  });

  it('serializes preview requests instead of firing a burst', async () => {
    const fetchMock = vi.mocked(fetch);
    let resolveFirst!: (response: Response) => void;
    let resolveSecond!: (response: Response) => void;
    fetchMock
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => {
          resolveSecond = resolve;
        }),
      );

    const first = loadSectionPreview('first');
    const second = loadSectionPreview('second');
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFirst(ok('First section'));
    await expect(first).resolves.toBe('First section');
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    resolveSecond(ok('Second section'));
    await expect(second).resolves.toBe('Second section');
  });

  it('gives up after the retry budget and surfaces the 429', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async () => tooMany());

    const pending = loadSectionPreview(CONTENT_ID);
    const settled = pending.then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await settled).toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not retry a non-rate-limit failure', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: 'InternalError' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      }),
    );

    await expect(loadSectionPreview(CONTENT_ID)).rejects.toMatchObject({
      status: 500,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rewrites internal asset URLs to authenticated document asset URLs', () => {
    expect(
      rewriteAssetUrls(`![alt](asset:${ASSET_ID}) and ![x](https://example.com/x.png)`, CONTENT_ID),
    ).toBe(
      `![alt](/api/documents/${CONTENT_ID}/assets/${ASSET_ID}) and ![x](https://example.com/x.png)`,
    );
  });
});
