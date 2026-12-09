// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSectionSpy } from './useSectionSpy';

type ObserverCallback = (
  entries: IntersectionObserverEntry[],
  observer: IntersectionObserver,
) => void;

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly elements = new Set<Element>();
  readonly callback: ObserverCallback;

  constructor(callback: ObserverCallback) {
    this.callback = callback;
    FakeIntersectionObserver.instances.push(this);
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

  emit(entries: Array<{ target: Element; top: number; intersecting: boolean }>): void {
    this.callback(
      entries.map(
        (entry) =>
          ({
            target: entry.target,
            isIntersecting: entry.intersecting,
            boundingClientRect: { top: entry.top } as DOMRectReadOnly,
          }) as IntersectionObserverEntry,
      ),
      this as unknown as IntersectionObserver,
    );
  }
}

function Harness({
  ids,
  enabled,
  onVisible,
}: {
  ids: string[];
  enabled: boolean;
  onVisible(nodeId: string): void;
}) {
  const { register } = useSectionSpy({ nodeIds: ids, enabled, onVisible });
  return (
    <div>
      {ids.map((id) => (
        <section key={id} data-node-id={id} ref={register(id)} />
      ))}
    </div>
  );
}

function elementFor(container: HTMLElement, id: string): Element {
  const element = container.querySelector(`[data-node-id="${id}"]`);
  if (element === null) throw new Error(`missing element ${id}`);
  return element;
}

beforeEach(() => {
  FakeIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useSectionSpy', () => {
  it('reports the topmost section inside the spy band', () => {
    const onVisible = vi.fn();
    const { container } = render(
      <Harness ids={['a', 'b', 'c']} enabled onVisible={onVisible} />,
    );
    const observer = FakeIntersectionObserver.instances[0]!;
    expect(observer.elements.size).toBe(3);

    observer.emit([
      { target: elementFor(container, 'a'), top: -240, intersecting: true },
      { target: elementFor(container, 'b'), top: 48, intersecting: true },
    ]);

    expect(onVisible).toHaveBeenLastCalledWith('a');
  });

  it('moves the visible section as the next one crosses the header', () => {
    const onVisible = vi.fn();
    const { container } = render(
      <Harness ids={['a', 'b']} enabled onVisible={onVisible} />,
    );
    const observer = FakeIntersectionObserver.instances[0]!;
    const a = elementFor(container, 'a');
    const b = elementFor(container, 'b');
    observer.emit([
      { target: a, top: -400, intersecting: true },
      { target: b, top: 40, intersecting: true },
    ]);
    expect(onVisible).toHaveBeenLastCalledWith('a');

    observer.emit([
      { target: a, top: -500, intersecting: false },
      { target: b, top: -8, intersecting: true },
    ]);
    expect(onVisible).toHaveBeenLastCalledWith('b');
  });

  it('does not observe when disabled or unsupported', () => {
    const onVisible = vi.fn();
    render(<Harness ids={['a']} enabled={false} onVisible={onVisible} />);
    expect(FakeIntersectionObserver.instances).toHaveLength(0);

    vi.stubGlobal('IntersectionObserver', undefined);
    render(<Harness ids={['a']} enabled onVisible={onVisible} />);
    expect(FakeIntersectionObserver.instances).toHaveLength(0);
  });
});
