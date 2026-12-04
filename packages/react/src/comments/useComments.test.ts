// @vitest-environment jsdom
import {act, renderHook, waitFor} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {useComments} from './useComments';
import type {
  CommentThread,
  CommentsAdapter,
  CreateCommentInput,
} from './types';

const author = {id: 'alice', name: 'Alice', color: '#2563eb'};

function textThread(): CommentThread {
  return {
    id: 'thread-text',
    documentId: 'doc-1',
    quote: 'quoted text',
    body: 'A text comment',
    author,
    anchor: {kind: 'text'},
    resolved: false,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    replies: [],
  };
}

function imageThread(): CommentThread {
  return {
    id: 'thread-image',
    documentId: 'doc-1',
    quote: '',
    body: 'An image pin',
    author,
    anchor: {kind: 'image', assetId: 'asset-1', x: 0.2, y: 0.75},
    resolved: false,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    replies: [],
  };
}

function adapterWith(created: CommentThread): CommentsAdapter {
  return {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn().mockResolvedValue(created),
    reply: vi.fn(),
    setResolved: vi.fn(),
    remove: vi.fn(),
  };
}

describe('useComments', () => {
  it('forwards image anchor fields to the adapter and stores the thread', async () => {
    const created = imageThread();
    const adapter = adapterWith(created);
    const {result} = renderHook(() => useComments(adapter, 'doc-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const input: CreateCommentInput = {
      id: 'thread-image',
      quote: '',
      body: 'An image pin',
      author,
      assetId: 'asset-1',
      x: 0.2,
      y: 0.75,
    };

    await act(async () => {
      await result.current.createThread(input);
    });

    expect(adapter.create).toHaveBeenCalledTimes(1);
    expect(adapter.create).toHaveBeenCalledWith('doc-1', input);
    expect(result.current.threads).toEqual([created]);
    expect(result.current.threads[0]?.anchor).toEqual({
      kind: 'image',
      assetId: 'asset-1',
      x: 0.2,
      y: 0.75,
    });
  });

  it('keeps text comment creation unchanged', async () => {
    const created = textThread();
    const adapter = adapterWith(created);
    const {result} = renderHook(() => useComments(adapter, 'doc-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.createThread({
        id: 'thread-text',
        quote: 'quoted text',
        body: 'A text comment',
        author,
      });
    });

    expect(adapter.create).toHaveBeenCalledWith('doc-1', {
      id: 'thread-text',
      quote: 'quoted text',
      body: 'A text comment',
      author,
    });
    expect(result.current.threads).toEqual([created]);
    expect(result.current.threads[0]?.anchor).toEqual({kind: 'text'});
  });
});
