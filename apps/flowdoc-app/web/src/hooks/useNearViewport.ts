import { useCallback, useEffect, useRef, useState } from 'react';

type NearViewportOptions = {
  rootMargin?: string;
};

type NearViewport = {
  nearIds: ReadonlySet<string>;
  register(nodeId: string): (element: HTMLElement | null) => void;
};

/**
 * Tracks which sections sit within roughly one viewport above or below the
 * reader. It is independent of the scroll spy: it only reports membership and
 * never swaps the live editor. Without IntersectionObserver every supplied id
 * counts as near, which keeps SSR and tests rendering the same document.
 */
export function useNearViewport(
  nodeIds: string[],
  options: NearViewportOptions = {},
): NearViewport {
  const rootMargin = options.rootMargin ?? '100% 0px';
  const [nearIds, setNearIds] = useState<ReadonlySet<string>>(
    () => (typeof IntersectionObserver === 'undefined' ? new Set(nodeIds) : new Set()),
  );
  const elementsRef = useRef(new Map<string, HTMLElement>());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const idsKey = nodeIds.join('|');

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setNearIds(new Set(nodeIds));
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setNearIds((current) => {
          const next = new Set(current);
          for (const entry of entries) {
            const id = (entry.target as HTMLElement).dataset.nodeId;
            if (id === undefined) continue;
            if (entry.isIntersecting) next.add(id);
            else next.delete(id);
          }
          return next;
        });
      },
      { rootMargin, threshold: 0 },
    );
    observerRef.current = observer;
    for (const element of elementsRef.current.values()) observer.observe(element);
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [idsKey, rootMargin]);

  useEffect(() => {
    const allowed = new Set(nodeIds);
    setNearIds((current) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of current) {
        if (allowed.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : current;
    });
  }, [idsKey]);

  const register = useCallback(
    (nodeId: string) =>
      (element: HTMLElement | null): void => {
        const previous = elementsRef.current.get(nodeId);
        if (previous !== undefined && previous !== element) {
          observerRef.current?.unobserve(previous);
        }
        if (element === null) {
          elementsRef.current.delete(nodeId);
          return;
        }
        elementsRef.current.set(nodeId, element);
        observerRef.current?.observe(element);
      },
    [],
  );

  return { nearIds, register };
}
