import { useEffect, useRef, useState } from 'react';

export type ContentEventStatus = 'connecting' | 'open' | 'closed';

const RECONNECT_DELAY_MS = 1_000;

/**
 * Subscribes to the content-change wake-ups for the section previews currently
 * on the page. One stream per tab, never one socket per section. A reconnect
 * resyncs every preview because a dropped listener may have missed a change.
 */
export function useContentEvents(
  documentIds: string[],
  onChanged: (documentId: string) => void,
  onResync?: () => void,
): { status: ContentEventStatus } {
  const [status, setStatus] = useState<ContentEventStatus>('connecting');
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  const onResyncRef = useRef(onResync);
  onResyncRef.current = onResync;
  // Only a stream that was actually dropped (error) needs a resync on reopen.
  // Swapping the document list tears the old stream down cleanly, so it must
  // not refetch every preview just because the reader scrolled.
  const resyncOnOpen = useRef(false);

  const idsKey = [...new Set(documentIds)].sort().join(',');
  // Scrolling swaps the near previews constantly; debounce the reconnect so a
  // burst of id changes does not tear down the stream per section. The initial
  // key connects immediately because the state starts equal to the first key.
  const [stableIdsKey, setStableIdsKey] = useState(idsKey);

  useEffect(() => {
    if (idsKey === stableIdsKey) return undefined;
    const timer = window.setTimeout(() => setStableIdsKey(idsKey), 400);
    return () => window.clearTimeout(timer);
  }, [idsKey, stableIdsKey]);

  useEffect(() => {
    const documents = stableIdsKey === '' ? [] : stableIdsKey.split(',');
    if (documents.length === 0) {
      setStatus('closed');
      return undefined;
    }

    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;

    const connect = (): void => {
      if (closed) return;
      const query = new URLSearchParams({ documents: documents.join(',') });
      source = new EventSource(`/api/content-events?${query.toString()}`);
      setStatus('connecting');

      source.onopen = () => {
        if (closed) return;
        setStatus('open');
        if (resyncOnOpen.current) {
          resyncOnOpen.current = false;
          onResyncRef.current?.();
        }
      };
      source.onerror = () => {
        if (closed) return;
        source?.close();
        source = null;
        setStatus('connecting');
        resyncOnOpen.current = true;
        reconnectTimer = window.setTimeout(connect, RECONNECT_DELAY_MS);
      };

      const dispatch = (event: MessageEvent): void => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(event.data)) as unknown;
        } catch {
          return;
        }
        if (typeof parsed !== 'object' || parsed === null) return;
        const documentId = (parsed as { documentId?: unknown }).documentId;
        if (typeof documentId !== 'string') return;
        if (!documents.includes(documentId)) return;
        onChangedRef.current(documentId);
      };

      source.onmessage = dispatch;
      source.addEventListener('document.changed', dispatch as EventListener);
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      source?.close();
      source = null;
      setStatus('closed');
    };
  }, [stableIdsKey]);

  return { status };
}
