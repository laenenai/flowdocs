// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTreeEvents } from './useTreeEvents';

type Listener = (event: MessageEvent) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: Listener | null = null;
  closed = false;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
  }

  emitOpen(): void {
    this.onopen?.();
  }

  emitError(): void {
    this.onerror?.();
  }

  emitMessage(data: unknown, lastEventId = ''): void {
    this.onmessage?.({ data: JSON.stringify(data), lastEventId } as MessageEvent);
  }

  emitNamed(type: string, data: unknown, lastEventId = ''): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ type, data: JSON.stringify(data), lastEventId } as MessageEvent);
    }
  }
}

const DOCUMENT_ID = '2db7472e-f902-41de-b547-ea52df68cb7d';

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.useFakeTimers();
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useTreeEvents', () => {
  it('opens the document stream and reports its status', () => {
    const { result } = renderHook(() => useTreeEvents(DOCUMENT_ID, vi.fn()));

    expect(FakeEventSource.instances[0]?.url).toBe(
      `/api/events?documents=${DOCUMENT_ID}`,
    );
    expect(result.current.status).toBe('connecting');

    act(() => FakeEventSource.instances[0]!.emitOpen());
    expect(result.current.status).toBe('open');
  });

  it('dispatches owner events and named recipient events', () => {
    const onEvent = vi.fn();
    renderHook(() => useTreeEvents(DOCUMENT_ID, onEvent));
    const source = FakeEventSource.instances[0]!;

    act(() =>
      source.emitMessage(
        {
          documentId: DOCUMENT_ID,
          treeVersion: 3,
          event: { type: 'tree.changed', treeVersion: 3, at: '2026-12-09T00:00:00Z' },
        },
        '41',
      ),
    );
    expect(onEvent).toHaveBeenLastCalledWith({
      type: 'tree.changed',
      treeVersion: 3,
      at: '2026-12-09T00:00:00Z',
    });

    act(() =>
      source.emitNamed('tree.invalidated', { type: 'tree.invalidated', cursor: 'opaque' }, '42'),
    );
    expect(onEvent).toHaveBeenLastCalledWith({
      type: 'tree.invalidated',
      cursor: 'opaque',
    });

    act(() =>
      source.emitNamed(
        'tree.reset',
        { documentId: DOCUMENT_ID, treeVersion: 4, snapshot: {} },
        '43',
      ),
    );
    expect(onEvent).toHaveBeenLastCalledWith({
      type: 'tree.reset',
      documentId: DOCUMENT_ID,
      treeVersion: 4,
      snapshot: {},
    });
  });

  it('reconnects from the last event id after an error', () => {
    const onEvent = vi.fn();
    const { result } = renderHook(() => useTreeEvents(DOCUMENT_ID, onEvent));
    const first = FakeEventSource.instances[0]!;

    act(() => first.emitOpen());
    act(() =>
      first.emitMessage(
        { documentId: DOCUMENT_ID, treeVersion: 2, event: { type: 'tree.changed' } },
        '77',
      ),
    );
    act(() => first.emitError());

    expect(first.closed).toBe(true);
    expect(result.current.status).toBe('connecting');

    act(() => vi.runOnlyPendingTimers());
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]!.url).toBe(
      `/api/events?documents=${DOCUMENT_ID}&afterEventSeq=77`,
    );
  });

  it('closes the stream on unmount', () => {
    const { unmount } = renderHook(() => useTreeEvents(DOCUMENT_ID, vi.fn()));
    const source = FakeEventSource.instances[0]!;

    unmount();

    expect(source.closed).toBe(true);
  });
});
