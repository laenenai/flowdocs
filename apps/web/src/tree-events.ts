/**
 * Tab-scoped reader for the tree event stream (`GET /api/events`).
 *
 * The server writes SSE-shaped frames: default events
 * (`id: N\ndata: {"documentId":...,"treeVersion":N,"event":{...}}`),
 * structure resets (`event: tree.reset` carrying a snapshot), and
 * comment-only heartbeats. This module turns that wire format into typed
 * messages so callers never parse SSE text themselves; `subscribeTreeEvents`
 * adds reconnects with a resumable `afterEventSeq` cursor.
 */

import {apiUrl, getApiAccessToken, type DocumentTreeSnapshot} from './api';

export type TreeEventPayload = {
  type: string;
  treeVersion: number;
  at: string;
  nodeId?: string;
  parentId?: string | null;
  position?: number;
  label?: string;
  restoredFrom?: number;
};

export type TreeStreamMessage =
  | {kind: 'event'; eventSeq: number; documentId: string; treeVersion: number; event: TreeEventPayload}
  | {kind: 'reset'; eventSeq: number; documentId: string; treeVersion: number; snapshot: DocumentTreeSnapshot};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Decodes one `\n\n`-delimited frame. Comment-only heartbeats, frames
 * without a numeric id, malformed JSON, and unknown event names return null
 * so a bad frame can never crash the reader; `tree.reset` frames carry the
 * snapshot every other frame carries the event payload.
 */
export function decodeTreeStreamFrame(frame: string): TreeStreamMessage | null {
  let id: string | null = null;
  let eventName: string | null = null;
  const dataLines: string[] = [];

  for (const rawLine of frame.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '' || line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    if (colon === -1) {
      continue;
    }
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'id') {
      id = value;
    } else if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
    // Other field names are ignored, per the SSE dispatch rules.
  }

  if (id === null || !/^\d+$/.test(id)) {
    // Without an id the reader could not resume; only comments omit it.
    return null;
  }
  if (dataLines.length === 0) {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(dataLines.join('\n'));
  } catch {
    return null;
  }
  if (!isRecord(payload)) {
    return null;
  }

  const eventSeq = Number(id);
  if (!Number.isSafeInteger(eventSeq)) {
    return null;
  }
  const {documentId, treeVersion} = payload;
  if (typeof documentId !== 'string' || typeof treeVersion !== 'number') {
    return null;
  }

  if (eventName === 'tree.reset') {
    if (!isRecord(payload.snapshot)) {
      return null;
    }
    return {
      kind: 'reset',
      eventSeq,
      documentId,
      treeVersion,
      snapshot: payload.snapshot as DocumentTreeSnapshot,
    };
  }

  if (eventName !== null) {
    // Unknown event names belong to frames this client cannot interpret.
    return null;
  }
  if (!isRecord(payload.event)) {
    return null;
  }
  return {
    kind: 'event',
    eventSeq,
    documentId,
    treeVersion,
    event: payload.event as TreeEventPayload,
  };
}

/**
 * Reads one SSE response to its end, dispatching every decoded frame in
 * arrival order. Aborting the signal returns promptly and cancels the
 * response body; a response without a body throws.
 */
export async function readTreeEventStream(
  response: Response,
  onMessage: (message: TreeStreamMessage) => void,
  signal?: AbortSignal,
  onReady?: () => void,
): Promise<void> {
  const body = response.body;
  if (body === null) {
    throw new Error('The event stream response has no body.');
  }
  if (signal?.aborted) {
    return;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let drained = false;
  let ready = false;

  // Resolves (never rejects) when the caller aborts, so a blocked `read()`
  // loses the race without leaving an unhandled rejection behind.
  let resolveAborted: () => void = () => {};
  const aborted = new Promise<void>((resolve) => {
    resolveAborted = resolve;
  });
  const handleAbort = (): void => {
    resolveAborted();
  };
  if (signal !== undefined) {
    signal.addEventListener('abort', handleAbort, {once: true});
  }
  const abortWins = aborted.then(() => null);

  const dispatchFrames = (): void => {
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      if (
        !ready &&
        frame.split('\n').some((line) => line === ': ready' || line === ': ready\r')
      ) {
        ready = true;
        onReady?.();
      }
      const message = decodeTreeStreamFrame(frame);
      if (message !== null) {
        onMessage(message);
      }
      boundary = buffer.indexOf('\n\n');
    }
  };

  try {
    for (;;) {
      const read =
        signal === undefined
          ? await reader.read()
          : await Promise.race([reader.read(), abortWins]);
      if (read === null) {
        return;
      }
      if (read.done) {
        drained = true;
        // The server terminates every frame with a blank line; anything
        // left is a truncated frame, which the decoder filters out.
        const tail = buffer + decoder.decode();
        const message = decodeTreeStreamFrame(tail);
        if (message !== null) {
          onMessage(message);
        }
        return;
      }
      buffer += decoder.decode(read.value, {stream: true});
      dispatchFrames();
    }
  } finally {
    if (signal !== undefined) {
      signal.removeEventListener('abort', handleAbort);
    }
    if (!drained) {
      // The stream did not end on its own: release the connection.
      try {
        await reader.cancel();
      } catch {
        // Already closed or errored; nothing left to release.
      }
    }
  }
}

const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 5_000;

/** Waits for `ms`, resolving early when the signal aborts. */
function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, {once: true});
  });
}

/**
 * Follows the tree event stream for the given documents until the signal
 * aborts, reconnecting with the last seen `eventSeq` as `afterEventSeq`.
 * Failed connections back off from 500 ms to at most 5 s; aborting returns
 * without another fetch.
 */
export async function subscribeTreeEvents(input: {
  documentIds: string[];
  onMessage: (message: TreeStreamMessage) => void;
  onReady?: () => void;
  signal?: AbortSignal;
}): Promise<void> {
  const {documentIds, onMessage, onReady, signal} = input;
  const documents = documentIds.join(',');
  let lastEventSeq: number | null = null;
  let retryDelayMs = INITIAL_RETRY_DELAY_MS;

  while (!signal?.aborted) {
    const parameters = new URLSearchParams({documents});
    if (lastEventSeq !== null) {
      parameters.set('afterEventSeq', String(lastEventSeq));
    }
    const headers = new Headers();
    const token = getApiAccessToken();
    if (token !== null) {
      headers.set('Authorization', `Bearer ${token}`);
    }

    try {
      const response = await fetch(apiUrl(`/api/events?${parameters.toString()}`), {
        headers,
        signal,
      });
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw new Error(
          `The event stream request failed with status ${response.status}.`,
        );
      }
      await readTreeEventStream(
        response,
        (message) => {
          lastEventSeq = message.eventSeq;
          onMessage(message);
        },
        signal,
        onReady,
      );
      retryDelayMs = INITIAL_RETRY_DELAY_MS;
    } catch {
      if (signal?.aborted) {
        return;
      }
    }

    if (signal?.aborted) {
      return;
    }

    await wait(retryDelayMs, signal);
    retryDelayMs = Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
  }
}
