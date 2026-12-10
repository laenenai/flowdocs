import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './client';
import { fetchCollabToken } from './collab';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function rejectionOf(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => null,
    (error: unknown) => error,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchCollabToken', () => {
  it('requests a token for the URL-encoded document id', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        token: 'signed-token',
        expiresAt: '2026-12-08T12:00:00Z',
      }),
    );

    await fetchCollabToken('document / 1');

    expect(fetchMock).toHaveBeenCalledWith(
      '/bff/collab-token?documentId=document%20%2F%201',
      expect.objectContaining({ credentials: 'same-origin' }),
    );
  });

  it('asks for a tree-scoped token only when requested', async () => {
    const fetchMock = vi.mocked(fetch).mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ token: 't', expiresAt: '2026-12-09T12:05:00Z' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
    );

    await fetchCollabToken('doc-1');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      '/bff/collab-token?documentId=doc-1',
    );

    await fetchCollabToken('doc-1', 'tree');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      '/bff/collab-token?documentId=doc-1&scope=tree',
    );
  });

  it('returns the decoded token and expiry', async () => {
    const token = {
      token: 'signed-token',
      expiresAt: '2026-12-08T12:00:00Z',
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(token));

    await expect(fetchCollabToken('document-1')).resolves.toEqual(token);
  });

  it('preserves the HTTP status and response body on failure', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: 'session expired' }, 401),
    );

    const error = await rejectionOf(() => fetchCollabToken('document-1'));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).body).toEqual({ error: 'session expired' });
  });

  it.each([
    ['a missing body', undefined],
    ['an empty token', { token: '', expiresAt: '2026-12-08T12:00:00Z' }],
    ['a non-string token', { token: 42, expiresAt: '2026-12-08T12:00:00Z' }],
    ['a missing expiry', { token: 'signed-token' }],
    ['an invalid expiry', { token: 'signed-token', expiresAt: 'tomorrow' }],
  ])('throws a status-0 ApiError for %s', async (_label, body) => {
    fetchMock.mockResolvedValueOnce(
      body === undefined ? new Response(null, { status: 200 }) : jsonResponse(body),
    );

    const error = await rejectionOf(() => fetchCollabToken('document-1'));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
  });
});
