// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { fetchCollabToken, type CollabToken } from '../api/collab';
import { useCollabToken } from './useCollabToken';

vi.mock('../api/collab', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/collab')>();
  return { ...actual, fetchCollabToken: vi.fn() };
});

const fetchCollabTokenMock = vi.mocked(fetchCollabToken);

function token(token: string, expiresAt = '2026-12-08T12:05:00.000Z'): CollabToken {
  return { token, expiresAt };
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T12:00:00.000Z'));
  fetchCollabTokenMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useCollabToken', () => {
  it('fetches the initial token', async () => {
    fetchCollabTokenMock.mockResolvedValueOnce(token('first'));

    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    expect(fetchCollabTokenMock).toHaveBeenCalledWith('doc-1');
    expect(result.current).toMatchObject({ token: 'first', error: null });
    expect(result.current.refresh).toBeInstanceOf(Function);
  });

  it('refreshes one minute before expiry and exposes the new token', async () => {
    fetchCollabTokenMock
      .mockResolvedValueOnce(token('first', '2026-12-08T12:05:00.000Z'))
      .mockResolvedValueOnce(token('second', '2026-12-08T12:10:00.000Z'));
    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    await act(async () => {
      vi.advanceTimersByTime(4 * 60 * 1000 - 1);
    });
    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });

    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(2);
    expect(result.current.token).toBe('second');
  });

  it('uses a minimum one-second delay for a near-expiry token', async () => {
    fetchCollabTokenMock
      .mockResolvedValueOnce(token('first', '2026-12-08T12:00:30.000Z'))
      .mockResolvedValueOnce(token('second', '2026-12-08T12:10:00.000Z'));
    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(2);
    expect(result.current.token).toBe('second');
  });

  it('returns a new token from an explicit refresh', async () => {
    fetchCollabTokenMock
      .mockResolvedValueOnce(token('first'))
      .mockResolvedValueOnce(token('second', '2026-12-08T12:10:00.000Z'));
    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    let refreshed: string | null | undefined;
    await act(async () => {
      refreshed = await result.current.refresh();
    });

    expect(refreshed).toBe('second');
    expect(result.current.token).toBe('second');
    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(2);
  });

  it('dedupes concurrent refreshes into one in-flight request', async () => {
    let resolveToken!: (value: CollabToken) => void;
    fetchCollabTokenMock.mockImplementationOnce(
      () =>
        new Promise<CollabToken>((resolve) => {
          resolveToken = resolve;
        }),
    );
    const { result } = renderHook(() => useCollabToken('doc-1'));

    let firstRefresh!: Promise<string | null | undefined>;
    let secondRefresh!: Promise<string | null | undefined>;
    act(() => {
      firstRefresh = result.current.refresh();
      secondRefresh = result.current.refresh();
    });
    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveToken(token('shared'));
      await Promise.all([firstRefresh, secondRefresh]);
    });
    await expect(firstRefresh).resolves.toBe('shared');
    await expect(secondRefresh).resolves.toBe('shared');
    expect(result.current.token).toBe('shared');
  });

  it('exposes an initial fetch failure and leaves the token null', async () => {
    const failure = new Error('offline');
    fetchCollabTokenMock.mockRejectedValueOnce(failure);

    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    expect(result.current.token).toBeNull();
    expect(result.current.error).toBe(failure);
  });

  it('returns null on refresh failure but preserves the last good token', async () => {
    const failure = new Error('token service unavailable');
    fetchCollabTokenMock
      .mockResolvedValueOnce(token('first'))
      .mockRejectedValueOnce(failure);
    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    let refreshed: string | null | undefined;
    await act(async () => {
      refreshed = await result.current.refresh();
    });

    expect(refreshed).toBeNull();
    expect(result.current.token).toBe('first');
    expect(result.current.error).toBe(failure);
  });

  it('surfaces a 401 as an ApiError with its status', async () => {
    fetchCollabTokenMock.mockRejectedValueOnce(
      new ApiError(401, { error: 'session expired' }),
    );

    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    expect(result.current.error).toBeInstanceOf(ApiError);
    expect((result.current.error as ApiError).status).toBe(401);
  });

  it('resets stale state and refetches when the document changes', async () => {
    let resolveSecond!: (value: CollabToken) => void;
    fetchCollabTokenMock
      .mockResolvedValueOnce(token('first'))
      .mockImplementationOnce(
        () =>
          new Promise<CollabToken>((resolve) => {
            resolveSecond = resolve;
          }),
      );
    const { result, rerender } = renderHook(
      ({ documentId }) => useCollabToken(documentId),
      { initialProps: { documentId: 'doc-1' } },
    );
    await flush();

    rerender({ documentId: 'doc-2' });
    expect(result.current).toMatchObject({ token: null, error: null });
    expect(fetchCollabTokenMock).toHaveBeenLastCalledWith('doc-2');

    await act(async () => {
      resolveSecond(token('second'));
      await Promise.resolve();
    });
    expect(result.current.token).toBe('second');
  });

  it('refreshes when the document becomes visible', async () => {
    fetchCollabTokenMock
      .mockResolvedValueOnce(token('first'))
      .mockResolvedValueOnce(token('visible', '2026-12-08T12:10:00.000Z'));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const { result } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });

    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(2);
    expect(result.current.token).toBe('visible');
  });

  it('clears the scheduled refresh on unmount', async () => {
    fetchCollabTokenMock.mockResolvedValueOnce(token('first'));
    const { unmount } = renderHook(() => useCollabToken('doc-1'));
    await flush();

    unmount();
    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000);
      await Promise.resolve();
    });

    expect(fetchCollabTokenMock).toHaveBeenCalledTimes(1);
  });

  it('passes the tree scope through to the token client', async () => {
    fetchCollabTokenMock.mockResolvedValueOnce(token('tree-token'));
    const { result } = renderHook(() => useCollabToken('tree-1', 'tree'));
    await flush();

    expect(fetchCollabTokenMock).toHaveBeenCalledWith('tree-1', 'tree');
    expect(result.current.token).toBe('tree-token');
  });

  it('does not fetch for an empty document id', async () => {
    const { result } = renderHook(() => useCollabToken(''));
    await flush();

    expect(fetchCollabTokenMock).not.toHaveBeenCalled();
    expect(result.current.token).toBeNull();
    await expect(result.current.refresh()).resolves.toBeUndefined();
  });
});
