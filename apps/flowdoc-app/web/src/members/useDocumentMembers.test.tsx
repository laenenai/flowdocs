// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
import {
  addMember,
  bootstrapMembers,
  removeMember,
  type DocumentMembers,
  type Member,
} from '../api/app';
import { useDocumentMembers } from './useDocumentMembers';

vi.mock('../api/app', () => ({
  addMember: vi.fn(),
  bootstrapMembers: vi.fn(),
  removeMember: vi.fn(),
}));

const bootstrapMock = vi.mocked(bootstrapMembers);
const addMemberMock = vi.mocked(addMember);
const removeMemberMock = vi.mocked(removeMember);

const owner: Member = {
  id: 'ada@example.test',
  label: 'Ada Lovelace',
  detail: 'Legal',
  role: 'owner',
  addedAt: '2026-12-09T09:00:00Z',
};

const reviewer: Member = {
  id: 'grace@example.test',
  label: 'Grace Hopper',
  detail: 'Engineering',
  role: 'member',
  addedAt: '2026-12-09T10:00:00Z',
};

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  bootstrapMock.mockReset();
  addMemberMock.mockReset();
  removeMemberMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('useDocumentMembers', () => {
  it('stays idle while there is no document id', async () => {
    const { result } = renderHook(() => useDocumentMembers('', owner.id));
    await flush();

    expect(bootstrapMock).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({
      members: [],
      canManage: false,
      isMember: false,
      loading: false,
      error: null,
    });
  });

  it('bootstraps on mount and exposes membership and management state', async () => {
    bootstrapMock.mockResolvedValueOnce({
      members: [owner],
      canManage: true,
    });

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );

    expect(result.current.loading).toBe(true);
    await flush();

    expect(bootstrapMock).toHaveBeenCalledWith('doc-1');
    expect(result.current).toMatchObject({
      members: [owner],
      canManage: true,
      isMember: true,
      loading: false,
      error: null,
    });
  });

  it('reports isMember false when the current person is absent', async () => {
    bootstrapMock.mockResolvedValueOnce({
      members: [owner],
      canManage: false,
    });

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', 'unknown@example.test'),
    );
    await flush();

    expect(result.current.isMember).toBe(false);
  });

  it('adds and removes members in local state', async () => {
    bootstrapMock.mockResolvedValueOnce({
      members: [owner],
      canManage: true,
    });
    addMemberMock.mockResolvedValueOnce(reviewer);
    removeMemberMock.mockResolvedValueOnce(undefined);

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );
    await flush();

    await act(async () => {
      await result.current.add(reviewer.id);
    });
    expect(addMemberMock).toHaveBeenCalledWith('doc-1', reviewer.id);
    expect(result.current.members).toEqual([owner, reviewer]);

    await act(async () => {
      await result.current.remove(reviewer.id);
    });
    expect(removeMemberMock).toHaveBeenCalledWith('doc-1', reviewer.id);
    expect(result.current.members).toEqual([owner]);
  });

  it('surfaces bootstrap failures without throwing from the effect', async () => {
    bootstrapMock.mockRejectedValueOnce(
      new ApiError(500, { error: 'members unavailable' }),
    );

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );
    await flush();

    expect(result.current).toMatchObject({
      members: [],
      canManage: false,
      isMember: false,
      loading: false,
      error: 'members unavailable',
    });
  });

  it('surfaces mutation failures without rejecting the action', async () => {
    bootstrapMock.mockResolvedValueOnce({
      members: [owner],
      canManage: true,
    });
    addMemberMock.mockRejectedValueOnce(
      new ApiError(409, { error: 'already a member' }),
    );

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );
    await flush();

    await act(async () => {
      await expect(result.current.add(reviewer.id)).resolves.toBeUndefined();
    });

    expect(result.current.error).toBe('already a member');
    expect(result.current.members).toEqual([owner]);
  });

  it('refresh bootstraps again and replaces the exposed state', async () => {
    bootstrapMock
      .mockResolvedValueOnce({ members: [owner], canManage: true })
      .mockResolvedValueOnce({
        members: [owner, reviewer],
        canManage: false,
      });

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );
    await flush();

    await act(async () => {
      await result.current.refresh();
    });

    expect(bootstrapMock).toHaveBeenCalledTimes(2);
    expect(result.current.members).toEqual([owner, reviewer]);
    expect(result.current.canManage).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('ignores an add that completes after the document changes', async () => {
    const addedToA: Member = {
      ...reviewer,
      id: 'henry@example.test',
      label: 'Henry Shell',
    };
    bootstrapMock
      .mockResolvedValueOnce({ members: [owner], canManage: true })
      .mockResolvedValueOnce({ members: [reviewer], canManage: false });
    let resolveAdd!: (member: Member) => void;
    addMemberMock.mockImplementationOnce(
      () =>
        new Promise<Member>((resolve) => {
          resolveAdd = resolve;
        }),
    );

    const { result, rerender } = renderHook(
      ({ documentId }) => useDocumentMembers(documentId, owner.id),
      { initialProps: { documentId: 'doc-a' } },
    );
    await flush();

    let pendingAdd!: Promise<void>;
    act(() => {
      pendingAdd = result.current.add(addedToA.id);
    });
    rerender({ documentId: 'doc-b' });
    await flush();
    expect(result.current.members).toEqual([reviewer]);
    expect(result.current.canManage).toBe(false);

    await act(async () => {
      resolveAdd(addedToA);
      await pendingAdd;
    });

    expect(result.current.members).toEqual([reviewer]);
    expect(result.current.canManage).toBe(false);
  });

  it('surfaces malformed bootstrap bodies without crashing member rendering', async () => {
    bootstrapMock.mockResolvedValueOnce({
      members: null,
      canManage: true,
    } as unknown as DocumentMembers);

    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );
    await flush();

    expect(result.current).toMatchObject({
      members: [],
      canManage: false,
      isMember: false,
      loading: false,
      error: 'The server returned an invalid member list.',
    });
  });

  it('clears management state when the current member removes themselves', async () => {
    bootstrapMock.mockResolvedValueOnce({
      members: [owner, reviewer],
      canManage: true,
    });
    removeMemberMock.mockResolvedValueOnce(undefined);
    const { result } = renderHook(() =>
      useDocumentMembers('doc-1', owner.id),
    );
    await flush();

    await act(async () => {
      await result.current.remove(owner.id);
    });

    expect(result.current.members).toEqual([reviewer]);
    expect(result.current.isMember).toBe(false);
    expect(result.current.canManage).toBe(false);
  });
});
