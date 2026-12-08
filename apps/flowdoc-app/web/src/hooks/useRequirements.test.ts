// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, getRequirements } from '../api/client';
import type { DocumentStatus, RequirementsProjection } from '../api/types';
import { useRequirements } from './useRequirements';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, getRequirements: vi.fn() };
});

const getRequirementsMock = vi.mocked(getRequirements);

/** A minimal valid projection, distinguishable by status and digest. */
function projection(
  status: DocumentStatus = 'draft',
  manifestDigest = 'digest-1',
): RequirementsProjection {
  return {
    status,
    manifestDigest,
    template: null,
    summary: {
      requiredTotal: 0,
      requiredMet: 0,
      requiredApproved: 0,
      blockingComments: 0,
      submissionMet: false,
    },
    blocks: [],
    checks: [],
    comments: [],
    sections: [],
    workflow: null,
    digestVersion: 1,
    reasons: [],
    latestSignoff: null,
    latestStatusEvent: null,
    allowedActions: [],
    canManageBlockingComments: false,
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < 10; tick += 1) {
      await Promise.resolve();
    }
  });
}

/** Drains microtasks outside `act` so a post-unmount state update warns. */
async function drain(): Promise<void> {
  for (let tick = 0; tick < 10; tick += 1) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  getRequirementsMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useRequirements', () => {
  it('never fetches while disabled or without a document id', async () => {
    const { result, rerender } = renderHook(
      ({ documentId, enabled }) => useRequirements(documentId, { enabled }),
      { initialProps: { documentId: 'doc-1' as string | null, enabled: false } },
    );
    await flush();

    expect(getRequirementsMock).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      projection: null,
      loading: false,
      error: null,
    });

    rerender({ documentId: null, enabled: true });
    await flush();

    expect(getRequirementsMock).not.toHaveBeenCalled();
    expect(result.current.projection).toBeNull();
    await expect(result.current.refresh()).resolves.toBeUndefined();
    expect(getRequirementsMock).not.toHaveBeenCalled();
  });

  it('fetches once for an enabled id and exposes the projection', async () => {
    getRequirementsMock.mockResolvedValue(projection('ready', 'digest-a'));

    const { result } = renderHook(() => useRequirements('doc-1'));
    expect(result.current.loading).toBe(true);
    expect(result.current.projection).toBeNull();

    await flush();

    expect(getRequirementsMock).toHaveBeenCalledTimes(1);
    expect(getRequirementsMock).toHaveBeenCalledWith('doc-1');
    expect(result.current.projection).toMatchObject({
      status: 'ready',
      manifestDigest: 'digest-a',
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('discards the previous document request when the id changes', async () => {
    let resolveFirst!: (value: RequirementsProjection) => void;
    getRequirementsMock
      .mockImplementationOnce(
        () =>
          new Promise<RequirementsProjection>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(projection('ready', 'digest-b'));

    const { result, rerender } = renderHook(
      ({ documentId }) => useRequirements(documentId),
      { initialProps: { documentId: 'doc-1' } },
    );

    rerender({ documentId: 'doc-2' });
    await flush();

    expect(getRequirementsMock).toHaveBeenLastCalledWith('doc-2');
    expect(result.current.projection).toMatchObject({
      status: 'ready',
      manifestDigest: 'digest-b',
    });

    // The abandoned doc-1 request answers late; it must not overwrite.
    await act(async () => {
      resolveFirst(projection('accepted', 'digest-a'));
      await Promise.resolve();
    });

    expect(result.current.projection).toMatchObject({
      status: 'ready',
      manifestDigest: 'digest-b',
    });
  });

  it('polls every 10 seconds while visible and not while hidden', async () => {
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('visible');
    getRequirementsMock.mockResolvedValue(projection());

    renderHook(() => useRequirements('doc-1'));
    await flush();
    expect(getRequirementsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(getRequirementsMock).toHaveBeenCalledTimes(2);

    visibility.mockReturnValue('hidden');
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    expect(getRequirementsMock).toHaveBeenCalledTimes(2);

    visibility.mockReturnValue('visible');
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(getRequirementsMock).toHaveBeenCalledTimes(3);
  });

  it('refetches when the window regains focus', async () => {
    getRequirementsMock
      .mockResolvedValueOnce(projection('draft'))
      .mockResolvedValueOnce(projection('ready', 'digest-b'));

    const { result } = renderHook(() => useRequirements('doc-1'));
    await flush();
    expect(getRequirementsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });

    expect(getRequirementsMock).toHaveBeenCalledTimes(2);
    expect(result.current.projection).toMatchObject({
      status: 'ready',
      manifestDigest: 'digest-b',
    });
  });

  it('clears loading when a superseding fetch settles even if the initial one never does', async () => {
    let resolveInitial!: (value: RequirementsProjection) => void;
    getRequirementsMock
      .mockImplementationOnce(
        () =>
          new Promise<RequirementsProjection>((resolve) => {
            resolveInitial = resolve;
          }),
      )
      .mockResolvedValueOnce(projection('ready', 'digest-b'));

    const { result } = renderHook(() => useRequirements('doc-1'));
    expect(result.current.loading).toBe(true);

    // Focus starts a second request before the initial one settles; the
    // second request supersedes it.
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
    });
    expect(getRequirementsMock).toHaveBeenCalledTimes(2);

    // The focus request settles while the initial one is still pending:
    // it owns the loading flag, so the flag clears and its projection is
    // shown (the panel's Refresh/Try again depends on this).
    await flush();
    expect(result.current.loading).toBe(false);
    expect(result.current.projection).toMatchObject({
      status: 'ready',
      manifestDigest: 'digest-b',
    });
    expect(result.current.error).toBeNull();

    // The initial request settles late; it must not overwrite anything.
    await act(async () => {
      resolveInitial(projection('draft', 'digest-a'));
      await Promise.resolve();
    });

    expect(result.current.projection).toMatchObject({
      status: 'ready',
      manifestDigest: 'digest-b',
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('refresh() re-fetches and rejects when the call fails', async () => {
    const failure = new ApiError(404, undefined);
    getRequirementsMock
      .mockResolvedValueOnce(projection('draft'))
      .mockRejectedValueOnce(failure);

    const { result } = renderHook(() => useRequirements('doc-1'));
    await flush();

    await act(async () => {
      await expect(result.current.refresh()).rejects.toBe(failure);
    });

    expect(getRequirementsMock).toHaveBeenCalledTimes(2);
    expect(getRequirementsMock).toHaveBeenLastCalledWith('doc-1');
  });

  it('sets error text from describeRequirementsError when the fetch rejects', async () => {
    getRequirementsMock.mockRejectedValueOnce(
      new ApiError(403, { error: 'forbidden' }),
    );

    const { result } = renderHook(() => useRequirements('doc-1'));
    await flush();

    expect(result.current.error).toBe(
      "You do not have access to this document's requirements.",
    );
    expect(result.current.projection).toBeNull();
    expect(result.current.loading).toBe(false);
  });

  it('sets no state when a pending fetch settles after unmount', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    let resolveFetch!: (value: RequirementsProjection) => void;
    getRequirementsMock.mockImplementationOnce(
      () =>
        new Promise<RequirementsProjection>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const { unmount } = renderHook(() => useRequirements('doc-1'));
    unmount();

    resolveFetch(projection('ready'));
    await drain();

    expect(consoleError).not.toHaveBeenCalled();
  });
});
