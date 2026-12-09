// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useContentEvents } from './useContentEvents';

type Listener = (event: MessageEvent) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readonly listeners = new Map<string, Set<Listener>>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: Listener | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, data: unknown): void {
    const event = { data: JSON.stringify(data) } as MessageEvent;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
    if (type === 'message') this.onmessage?.(event);
  }

  open(): void {
    this.onopen?.();
  }

  fail(): void {
    this.onerror?.();
  }
}

function Harness({
  ids,
  onChanged,
  onResync,
}: {
  ids: string[];
  onChanged(documentId: string): void;
  onResync?(): void;
}) {
  useContentEvents(ids, onChanged, onResync);
  return null;
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useContentEvents', () => {
  it('subscribes to the listed content documents', () => {
    render(<Harness ids={['a', 'b']} onChanged={vi.fn()} />);
    const source = FakeEventSource.instances[0]!;
    expect(source.url).toContain('/api/content-events?');
    expect(source.url).toContain('documents=a%2Cb');
  });

  it('reports only changes for a followed document', () => {
    const onChanged = vi.fn();
    render(<Harness ids={['a', 'b']} onChanged={onChanged} />);
    const source = FakeEventSource.instances[0]!;

    act(() => source.emit('document.changed', { documentId: 'b' }));
    expect(onChanged).toHaveBeenCalledWith('b');

    onChanged.mockClear();
    act(() => source.emit('document.changed', { documentId: 'c' }));
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('resyncs after a reconnect but not on the first open', () => {
    vi.useFakeTimers();
    try {
      const onResync = vi.fn();
      render(<Harness ids={['a']} onChanged={vi.fn()} onResync={onResync} />);
      const first = FakeEventSource.instances[0]!;

      act(() => first.open());
      expect(onResync).not.toHaveBeenCalled();

      act(() => first.fail());
      act(() => vi.advanceTimersByTime(1000));
      const second = FakeEventSource.instances[1]!;
      act(() => second.open());
      expect(onResync).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not subscribe when there are no content documents', () => {
    render(<Harness ids={[]} onChanged={vi.fn()} />);
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it('debounces document-list changes instead of reconnecting per id', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<Harness ids={['a']} onChanged={vi.fn()} />);
      expect(FakeEventSource.instances).toHaveLength(1);

      rerender(<Harness ids={['a', 'b']} onChanged={vi.fn()} />);
      act(() => vi.advanceTimersByTime(399));
      expect(FakeEventSource.instances).toHaveLength(1);

      act(() => vi.advanceTimersByTime(1));
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances[1]!.url).toContain('documents=a%2Cb');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not resync when the document list changes the stream', () => {
    vi.useFakeTimers();
    try {
      const onResync = vi.fn();
      const { rerender } = render(
        <Harness ids={['a']} onChanged={vi.fn()} onResync={onResync} />,
      );
      act(() => FakeEventSource.instances[0]!.open());
      expect(onResync).not.toHaveBeenCalled();

      rerender(<Harness ids={['a', 'b']} onChanged={vi.fn()} onResync={onResync} />);
      act(() => vi.advanceTimersByTime(400));
      expect(FakeEventSource.instances).toHaveLength(2);

      act(() => FakeEventSource.instances[1]!.open());
      expect(onResync).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
