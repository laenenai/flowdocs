import { useEffect, useRef, useState } from 'react';

import type { TreeEvent } from '../api/review';

export type TreeEventStatus = 'connecting' | 'open' | 'closed';

const RECONNECT_DELAY_MS = 1_000;

/** Named SSE events the tree server may deliver; owner events use `message`. */
const NAMED_EVENTS = [
  'tree.snapshot',
  'tree.invalidated',
  'tree.reset',
  'tree.changed',
  'tree.node.created',
  'tree.node.moved',
  'tree.node.renamed',
  'tree.node.deleted',
  'tree.node.visibility',
  'tree.node.acl',
  'tree.restored',
  'tree.instantiated',
  'tree.template.applied',
] as const;

function toTreeEvent(data: string, fallbackType: string): TreeEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const nested = record.event;
  if (
    typeof nested === 'object' &&
    nested !== null &&
    typeof (nested as { type?: unknown }).type === 'string'
  ) {
    return nested as TreeEvent;
  }
  if (typeof record.type === 'string') {
    return record as TreeEvent;
  }
  if (fallbackType !== 'message') {
    return { type: fallbackType, ...record };
  }
  return null;
}

/**
 * Subscribe to one tree's SSE stream. The server's durable cursor is the
 * `id:` field: a reconnect reopens the stream with `afterEventSeq=<cursor>`
 * (the server accepts an opaque section cursor or the owner's numeric one)
 * so no event between the disconnect and reconnect is lost.
 */
export function useTreeEvents(
  documentId: string,
  onEvent: (event: TreeEvent) => void,
): { status: TreeEventStatus } {
  const [status, setStatus] = useState<TreeEventStatus>('connecting');
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (documentId === '') {
      setStatus('closed');
      return undefined;
    }

    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let closed = false;
    let lastEventId = '';

    const connect = (): void => {
      if (closed) return;
      const query = new URLSearchParams({ documents: documentId });
      if (lastEventId !== '') query.set('afterEventSeq', lastEventId);
      source = new EventSource(`/api/events?${query.toString()}`);
      setStatus('connecting');

      source.onopen = () => {
        if (!closed) setStatus('open');
      };
      source.onerror = () => {
        if (closed) return;
        source?.close();
        source = null;
        setStatus('connecting');
        reconnectTimer = window.setTimeout(connect, RECONNECT_DELAY_MS);
      };

      const dispatch = (event: MessageEvent): void => {
        if (typeof event.lastEventId === 'string' && event.lastEventId !== '') {
          lastEventId = event.lastEventId;
        }
        const parsed = toTreeEvent(String(event.data), event.type || 'message');
        if (parsed !== null) onEventRef.current(parsed);
      };

      source.onmessage = dispatch;
      for (const type of NAMED_EVENTS) {
        source.addEventListener(type, dispatch as EventListener);
      }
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
  }, [documentId]);

  return { status };
}
