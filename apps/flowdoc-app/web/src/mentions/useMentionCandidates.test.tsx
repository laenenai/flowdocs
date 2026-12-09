// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MentionCandidate } from 'flowdoc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import { searchMentionCandidates, type Person } from '../api/app';
import { useMentionCandidates } from './useMentionCandidates';

vi.mock('../api/app', () => ({
  searchMentionCandidates: vi.fn(),
}));

const searchMock = vi.mocked(searchMentionCandidates);

const ada: Person = {
  id: 'ada@example.test',
  label: 'Ada Lovelace',
  detail: 'Legal',
};

beforeEach(() => {
  searchMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useMentionCandidates', () => {
  it('returns no config while there is no document id', () => {
    const { result } = renderHook(() => useMentionCandidates('', true));

    expect(result.current).toEqual({
      config: undefined,
      notAMember: false,
      error: null,
    });
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('returns no config for a non-member and never searches', () => {
    const { result } = renderHook(() =>
      useMentionCandidates('doc-1', false),
    );

    expect(result.current).toEqual({
      config: undefined,
      notAMember: false,
      error: null,
    });
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('provides a stable config whose search forwards query and abort', async () => {
    searchMock.mockResolvedValueOnce([ada]);
    const controller = new AbortController();
    const { result, rerender } = renderHook(
      ({ documentId, isMember }) =>
        useMentionCandidates(documentId, isMember),
      { initialProps: { documentId: 'doc-1', isMember: true } },
    );
    const initialConfig = result.current.config;

    expect(initialConfig).toBeDefined();
    expect(initialConfig?.maxResults).toBe(8);
    rerender({ documentId: 'doc-1', isMember: true });
    expect(result.current.config).toBe(initialConfig);

    let candidates: MentionCandidate[] | undefined;
    await act(async () => {
      candidates = await initialConfig?.search('Ada', controller.signal);
    });

    expect(searchMock).toHaveBeenCalledWith(
      'doc-1',
      'Ada',
      controller.signal,
    );
    expect(candidates).toEqual([ada]);
    expect(result.current.config).toBe(initialConfig);
  });

  it('turns a 403 into notAMember, returns no candidates, and removes config', async () => {
    searchMock.mockRejectedValueOnce(
      new ApiError(403, { error: 'NotAMember' }),
    );
    const { result } = renderHook(() =>
      useMentionCandidates('doc-1', true),
    );

    let candidates: MentionCandidate[] | undefined;
    await act(async () => {
      candidates = await result.current.config?.search('Ada');
    });

    expect(candidates).toEqual([]);
    expect(result.current.notAMember).toBe(true);
    expect(result.current.config).toBeUndefined();
    expect(result.current.error).toBeNull();
  });

  it('preserves an engine authorization 403 as an error', async () => {
    searchMock.mockRejectedValueOnce(
      new ApiError(403, { error: 'document access forbidden' }),
    );
    const { result } = renderHook(() =>
      useMentionCandidates('doc-1', true),
    );
    const initialConfig = result.current.config;

    let candidates: MentionCandidate[] | undefined;
    await act(async () => {
      candidates = await result.current.config?.search('Ada');
    });

    expect(candidates).toEqual([]);
    expect(result.current.notAMember).toBe(false);
    expect(result.current.error).toBe('document access forbidden');
    expect(result.current.config).toBe(initialConfig);
  });

  it('surfaces other search failures without rejecting into the editor', async () => {
    searchMock.mockRejectedValueOnce(
      new ApiError(500, { error: 'mentions unavailable' }),
    );
    const { result } = renderHook(() =>
      useMentionCandidates('doc-1', true),
    );
    const initialConfig = result.current.config;

    let candidates: MentionCandidate[] | undefined;
    await act(async () => {
      candidates = await result.current.config?.search('Ada');
    });

    expect(candidates).toEqual([]);
    expect(result.current.error).toBe('mentions unavailable');
    expect(result.current.notAMember).toBe(false);
    expect(result.current.config).toBe(initialConfig);
  });

  it('ignores a previous document search that completes with 403', async () => {
    let rejectSearch!: (cause: unknown) => void;
    searchMock.mockImplementationOnce(
      () =>
        new Promise<Person[]>((_, reject) => {
          rejectSearch = reject;
        }),
    );
    const { result, rerender } = renderHook(
      ({ documentId }) => useMentionCandidates(documentId, true),
      { initialProps: { documentId: 'doc-a' } },
    );
    const configA = result.current.config;
    if (!configA) {
      throw new Error('expected a config for doc-a');
    }

    let pendingSearch!: Promise<MentionCandidate[]>;
    act(() => {
      pendingSearch = Promise.resolve(configA.search('Ada'));
    });
    rerender({ documentId: 'doc-b' });
    expect(result.current.config).toBeDefined();

    let candidates: MentionCandidate[] | undefined;
    await act(async () => {
      rejectSearch(new ApiError(403, { error: 'NotAMember' }));
      candidates = await pendingSearch;
    });

    expect(candidates).toEqual([]);
    expect(result.current.notAMember).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.config).toBeDefined();
  });
});
