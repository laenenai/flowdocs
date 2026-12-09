import { useCallback, useEffect, useRef } from 'react';

type SectionSpyInput = {
  nodeIds: string[];
  enabled: boolean;
  onVisible(nodeId: string): void;
};

type SectionSpy = {
  register(nodeId: string): (element: HTMLElement | null) => void;
};

/** The band below the sticky app header where a section counts as visible. */
const ROOT_MARGIN = '-96px 0px -55% 0px';

/**
 * Tracks which rendered section sits under the sticky header. It only reports
 * a section id; it never mutates activation, so scrolling cannot swap the live
 * editor. The topmost section that has crossed the header wins.
 */
export function useSectionSpy({ nodeIds, enabled, onVisible }: SectionSpyInput): SectionSpy {
  const elementsRef = useRef(new Map<string, HTMLElement>());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const visibleRef = useRef<string | null>(null);
  const intersectingRef = useRef(new Map<string, number>());
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;

  const idsKey = nodeIds.join('|');

  const pick = useCallback((tops: Map<string, number>): string | null => {
    let above: string | null = null;
    let aboveTop = Number.NEGATIVE_INFINITY;
    let below: string | null = null;
    let belowTop = Number.POSITIVE_INFINITY;
    for (const [id, top] of tops) {
      if (top <= 0) {
        if (top > aboveTop) {
          above = id;
          aboveTop = top;
        }
      } else if (top < belowTop) {
        below = id;
        belowTop = top;
      }
    }
    return above ?? below;
  }, []);

  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === 'undefined') {
      observerRef.current = null;
      return;
    }
    const tops = intersectingRef.current;
    tops.clear();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.nodeId;
          if (id === undefined) continue;
          if (entry.isIntersecting) tops.set(id, entry.boundingClientRect.top);
          else tops.delete(id);
        }
        const next = pick(tops);
        if (next !== null && next !== visibleRef.current) {
          visibleRef.current = next;
          onVisibleRef.current(next);
        }
      },
      { rootMargin: ROOT_MARGIN, threshold: [0, 1] },
    );
    observerRef.current = observer;
    for (const element of elementsRef.current.values()) observer.observe(element);
    return () => {
      observer.disconnect();
      observerRef.current = null;
      tops.clear();
      visibleRef.current = null;
    };
  }, [enabled, idsKey, pick]);

  const register = useCallback(
    (nodeId: string) => (element: HTMLElement | null): void => {
      const previous = elementsRef.current.get(nodeId);
      if (previous !== undefined && previous !== element) {
        observerRef.current?.unobserve(previous);
      }
      if (element === null) {
        elementsRef.current.delete(nodeId);
        intersectingRef.current.delete(nodeId);
        return;
      }
      elementsRef.current.set(nodeId, element);
      observerRef.current?.observe(element);
    },
    [],
  );

  return { register };
}
