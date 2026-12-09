// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useNearViewport } from './useNearViewport';

class FakeObserver {
  static instances: FakeObserver[] = [];
  readonly rootMargin: string;
  readonly elements = new Set<Element>();

  constructor(
    private readonly callback: IntersectionObserverCallback,
    options?: IntersectionObserverInit,
  ) {
    this.rootMargin = options?.rootMargin ?? '';
    FakeObserver.instances.push(this);
  }

  observe(element: Element): void {
    this.elements.add(element);
  }

  unobserve(element: Element): void {
    this.elements.delete(element);
  }

  disconnect(): void {
    this.elements.clear();
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }

  emit(entries: Array<{ target: Element; intersecting: boolean }>): void {
    this.callback(
      entries.map((entry) => ({
        target: entry.target,
        isIntersecting: entry.intersecting,
        boundingClientRect: {} as DOMRectReadOnly,
      })) as IntersectionObserverEntry[],
      this as unknown as IntersectionObserver,
    );
  }
}

beforeEach(() => {
  FakeObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeObserver);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useNearViewport', () => {
  it('tracks only sections inside the margin', () => {
    const { result } = renderHook(() => useNearViewport(['a', 'b']));
    const observer = FakeObserver.instances[0]!;
    expect(observer.rootMargin).toBe('100% 0px');

    const a = document.createElement('section');
    a.dataset.nodeId = 'a';
    const b = document.createElement('section');
    b.dataset.nodeId = 'b';
    act(() => {
      result.current.register('a')(a);
      result.current.register('b')(b);
      observer.emit([
        { target: a, intersecting: true },
        { target: b, intersecting: false },
      ]);
    });

    expect([...result.current.nearIds]).toEqual(['a']);
  });

  it('treats every id as near without IntersectionObserver', () => {
    vi.unstubAllGlobals();
    const { result } = renderHook(() => useNearViewport(['a', 'b']));
    expect([...result.current.nearIds].sort()).toEqual(['a', 'b']);
  });

  it('keeps register stable and unobserves a replaced element', () => {
    const { result, rerender } = renderHook(() => useNearViewport(['a']));
    const observer = FakeObserver.instances[0]!;

    const first = document.createElement('section');
    first.dataset.nodeId = 'a';
    const second = document.createElement('section');
    second.dataset.nodeId = 'a';

    const registerBefore = result.current.register;
    act(() => {
      result.current.register('a')(first);
    });
    expect(observer.elements.has(first)).toBe(true);

    rerender();
    expect(result.current.register).toBe(registerBefore);

    act(() => {
      result.current.register('a')(second);
    });
    expect(observer.elements.has(first)).toBe(false);
    expect(observer.elements.has(second)).toBe(true);
  });
});
