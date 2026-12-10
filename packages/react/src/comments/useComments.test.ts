// @vitest-environment jsdom
import {act, cleanup, renderHook, waitFor} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {useComments} from './useComments';
import type {
  CommentEvent,
  CommentThread,
  CommentsAdapter,
  CreateCommentInput,
} from './types';

afterEach(cleanup);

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

/**
 * Adapter with a mock live stream: `subscribe` captures the listener,
 * `emit` delivers events to it, and `unsubscribe` records teardown.
 */
function makeAdapter(): CommentsAdapter & {
  emit: (event: Partial<CommentEvent>) => void;
  unsubscribe: ReturnType<typeof vi.fn>;
} {
  let listener: ((event: CommentEvent) => void) | null = null;
  const unsubscribe = vi.fn();
  return {
    list: vi.fn().mockResolvedValue([]),
    create: vi.fn(),
    reply: vi.fn(),
    setResolved: vi.fn(),
    remove: vi.fn(),
    subscribe: vi.fn(
      (_documentId: string, onEvent: (event: CommentEvent) => void) => {
        listener = onEvent;
        return unsubscribe;
      },
    ),
    emit: (event: Partial<CommentEvent>) => {
      listener?.({
        documentId: 'doc',
        threadId: 'thread-1',
        kind: 'updated',
        at: '2026-12-09T00:00:00.000Z',
        ...event,
      });
    },
    unsubscribe,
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

  it('refreshes once per burst of events', async () => {
    const adapter = makeAdapter();
    const {result} = renderHook(() => useComments(adapter, 'doc'));
    act(() => { adapter.emit({threadId: 'a'}); adapter.emit({threadId: 'b'}); });
    await waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(2)); // initial + one refresh
  });

  it('unsubscribes and cancels the pending refresh on unmount', async () => {
    const adapter = makeAdapter();
    const {unmount} = renderHook(() => useComments(adapter, 'doc'));

    await waitFor(() => expect(adapter.list).toHaveBeenCalledTimes(1));

    act(() => {
      adapter.emit({threadId: 'a'});
    });
    act(() => {
      unmount();
    });

    expect(adapter.unsubscribe).toHaveBeenCalledTimes(1);
    // The 100 ms debounce must have been cleared with the subscription, so
    // the queued refresh never reaches the adapter.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(adapter.list).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes when the adapter changes', async () => {
    const first = makeAdapter();
    const second = makeAdapter();
    const {rerender} = renderHook(
      ({adapter}: {adapter: CommentsAdapter}) => useComments(adapter, 'doc'),
      {initialProps: {adapter: first}},
    );

    await waitFor(() => expect(first.list).toHaveBeenCalledTimes(1));
    rerender({adapter: second});

    expect(first.unsubscribe).toHaveBeenCalledTimes(1);
    expect(second.subscribe).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(second.list).toHaveBeenCalledTimes(1));
  });

  it('keeps polling when the adapter has no subscribe', async () => {
    const list = vi.fn().mockResolvedValue([]);
    const adapter: CommentsAdapter = {
      list,
      create: vi.fn(),
      reply: vi.fn(),
      setResolved: vi.fn(),
      remove: vi.fn(),
    };

    renderHook(() => useComments(adapter, 'doc-1', 50));

    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(3),
    );
  });

  it('falls back to polling and does not crash when subscribe throws', async () => {
    const list = vi.fn().mockResolvedValue([]);
    const adapter: CommentsAdapter = {
      list,
      create: vi.fn(),
      reply: vi.fn(),
      setResolved: vi.fn(),
      remove: vi.fn(),
      subscribe: vi.fn(() => {
        throw new Error('stream unavailable');
      }),
    };

    const {result} = renderHook(() => useComments(adapter, 'doc-1', 50));

    await waitFor(() =>
      expect(list.mock.calls.length).toBeGreaterThanOrEqual(2),
    );
    expect(result.current.error).toBeNull();
  });
});
