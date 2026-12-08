// @vitest-environment node
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {setApiAccessToken, type DocumentTreeSnapshot} from './api';
import {
  createTreeEventCoalescer,
  decodeTreeStreamFrame,
  readTreeEventStream,
  subscribeTreeEvents,
  type TreeStreamMessage,
} from './tree-events';

const DOC_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOC_ID = '22222222-2222-4222-8222-222222222222';

const MOVED_EVENT = {
  type: 'tree.node.moved',
  treeVersion: 7,
  nodeId: 'node-2',
  parentId: 'node-1',
  position: 1,
  at: '2026-12-08T10:00:00.000Z',
};

const SNAPSHOT: DocumentTreeSnapshot = {
  documentId: DOC_ID,
  treeVersion: 8,
  rootId: 'node-1',
  nodes: [
    {
      id: 'node-1',
      parentId: null,
      position: 0,
      kind: 'section',
      label: 'Root',
      contentDocumentId: DOC_ID,
    },
  ],
};

function eventData(treeVersion: number): string {
  return JSON.stringify({documentId: DOC_ID, treeVersion, event: MOVED_EVENT});
}

function resetData(treeVersion: number): string {
  return JSON.stringify({documentId: DOC_ID, treeVersion, snapshot: SNAPSHOT});
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    headers: {'Content-Type': 'text/event-stream'},
  });
}

/** A stream that delivers one frame and then stays open until canceled. */
function openStreamResponse(frame: string): {
  response: Response;
  wasCanceled: () => boolean;
} {
  const encoder = new TextEncoder();
  let canceled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frame));
    },
    cancel() {
      canceled = true;
    },
  });
  return {
    response: new Response(stream, {
      headers: {'Content-Type': 'text/event-stream'},
    }),
    wasCanceled: () => canceled,
  };
}

describe('decodeTreeStreamFrame', () => {
  it('decodes a default frame to an event message', () => {
    expect(decodeTreeStreamFrame(`id: 42\ndata: ${eventData(7)}`)).toEqual({
      kind: 'event',
      eventSeq: 42,
      documentId: DOC_ID,
      treeVersion: 7,
      event: MOVED_EVENT,
    });
  });

  it('decodes a tree.reset frame to a reset message with the snapshot', () => {
    const frame = `event: tree.reset\nid: 43\ndata: ${resetData(8)}`;
    expect(decodeTreeStreamFrame(frame)).toEqual({
      kind: 'reset',
      eventSeq: 43,
      documentId: DOC_ID,
      treeVersion: 8,
      snapshot: SNAPSHOT,
    });
  });

  it('ignores comment and heartbeat frames', () => {
    expect(decodeTreeStreamFrame(': connected')).toBeNull();
    expect(decodeTreeStreamFrame(': keep-alive')).toBeNull();
  });

  it('ignores malformed JSON data', () => {
    expect(decodeTreeStreamFrame(`id: 9\ndata: {"documentId": ${DOC_ID}`)).toBeNull();
  });

  it('joins multi-line data fields before parsing', () => {
    const json = eventData(7);
    const splitAt = json.indexOf('"event"');
    const frame = `id: 42\ndata: ${json.slice(0, splitAt)}\ndata: ${json.slice(splitAt)}`;
    expect(decodeTreeStreamFrame(frame)).toEqual({
      kind: 'event',
      eventSeq: 42,
      documentId: DOC_ID,
      treeVersion: 7,
      event: MOVED_EVENT,
    });
  });

  it('ignores frames that carry no numeric id', () => {
    expect(decodeTreeStreamFrame(`data: ${eventData(7)}`)).toBeNull();
  });

  it('ignores frames with an unknown event name', () => {
    expect(decodeTreeStreamFrame(`event: tree.future\ndata: ${eventData(7)}`)).toBeNull();
  });

  it('decodes an opaque recipient invalidation without exposing a numeric cursor', () => {
    const cursor = 'opaque_recipient-bound.cursor';
    expect(decodeTreeStreamFrame(`event: tree.invalidated\nid: ${cursor}\ndata: ${JSON.stringify({type: 'tree.invalidated', cursor})}`)).toEqual({
      kind: 'invalidate', eventSeq: 0, cursor, documentId: null, treeVersion: null,
    });
  });

  it('decodes a fresh scoped recipient snapshot and keeps rootId null', () => {
    const cursor = 'opaque_cursor';
    const projection = {
      scope: 'section',
      target: {treeId: DOC_ID, nodeId: 'bound', documentId: 'internal'},
      rootId: null,
      nodes: [{id: 'bound', kind: 'section', label: 'Bound', contentDocumentId: 'internal', capabilities: {read: true, comment: false, edit: false, review: false, manage_tree: false}}],
    };
    expect(decodeTreeStreamFrame(`event: tree.snapshot\nid: ${cursor}\ndata: ${JSON.stringify({type: 'tree.snapshot', cursor, snapshot: projection})}`)).toEqual({
      kind: 'reset', eventSeq: 0, cursor, documentId: DOC_ID, treeVersion: null, snapshot: projection,
    });
  });
});

describe('createTreeEventCoalescer', () => {
  afterEach(() => vi.useRealTimers());
  it('coalesces bursts for 250 ms and lets a reset supersede pending events', () => {
    vi.useFakeTimers();
    const flush = vi.fn();
    const coalescer = createTreeEventCoalescer(flush);
    coalescer.push({kind: 'event', eventSeq: 1, documentId: DOC_ID, treeVersion: 1, event: MOVED_EVENT});
    coalescer.push({kind: 'reset', eventSeq: 2, documentId: DOC_ID, treeVersion: 2, snapshot: SNAPSHOT});
    coalescer.push({kind: 'event', eventSeq: 3, documentId: DOC_ID, treeVersion: 3, event: MOVED_EVENT});
    vi.advanceTimersByTime(249);
    expect(flush).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(flush.mock.calls[0]?.[0].map((message: TreeStreamMessage) => message.eventSeq)).toEqual([2, 3]);
    coalescer.close();
    vi.useRealTimers();
  });
});

describe('readTreeEventStream', () => {
  it('dispatches two frames split across chunks in order', async () => {
    const firstFrame = `id: 4\ndata: ${eventData(4)}\n\n`;
    const resetFrame = `event: tree.reset\nid: 5\ndata: ${resetData(5)}\n\n`;
    const cut = resetFrame.indexOf('"rootId"');
    const response = sseResponse([
      `: connected\n\n${firstFrame}${resetFrame.slice(0, cut)}`,
      resetFrame.slice(cut),
    ]);

    const messages: TreeStreamMessage[] = [];
    await readTreeEventStream(response, (message) => messages.push(message));

    expect(messages).toEqual([
      {
        kind: 'event',
        eventSeq: 4,
        documentId: DOC_ID,
        treeVersion: 4,
        event: MOVED_EVENT,
      },
      {
        kind: 'reset',
        eventSeq: 5,
        documentId: DOC_ID,
        treeVersion: 5,
        snapshot: SNAPSHOT,
      },
    ]);
  });

  it('fires onReady once for ready comments and not for connected comments', async () => {
    const response = sseResponse([
      ': connected\n\n: ready\n\n: connected\n\n: ready\n\n',
    ]);
    const onReady = vi.fn();

    await readTreeEventStream(response, () => {}, undefined, onReady);

    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('throws when the response has no body', async () => {
    await expect(
      readTreeEventStream(new Response(null), () => {}),
    ).rejects.toThrow('body');
  });

  it('stops reading and cancels the stream when the signal aborts', async () => {
    const {response, wasCanceled} = openStreamResponse(
      `id: 4\ndata: ${eventData(4)}\n\n`,
    );
    const controller = new AbortController();
    const messages: TreeStreamMessage[] = [];
    const done = readTreeEventStream(
      response,
      (message) => messages.push(message),
      controller.signal,
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(messages).toHaveLength(1);

    controller.abort();
    await done;

    expect(wasCanceled()).toBe(true);
    expect(messages).toHaveLength(1);
  });
});

describe('subscribeTreeEvents', () => {
  const fetchMock = vi.fn<typeof fetch>();

  function lastFetchCall(index: number): {url: string; init: RequestInit} {
    const call = fetchMock.mock.calls[index];
    if (call === undefined) {
      throw new Error(`Expected fetch call ${index}.`);
    }
    // The sandbox .env may set VITE_API_URL; assertions are about the API path.
    const url = String(call[0]).replace(/^https?:\/\/[^/]+/, '');
    return {url, init: call[1] ?? {}};
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    setApiAccessToken(null);
    fetchMock.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reconnects with the last eventSeq as the cursor', async () => {
    setApiAccessToken('tree-token');
    fetchMock
      .mockResolvedValueOnce(sseResponse([`id: 5\ndata: ${eventData(7)}\n\n`]))
      .mockResolvedValueOnce(sseResponse([`id: 6\ndata: ${eventData(8)}\n\n`]));

    const controller = new AbortController();
    const messages: TreeStreamMessage[] = [];
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID, OTHER_DOC_ID],
      onMessage: (message) => messages.push(message),
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const first = lastFetchCall(0);
    expect(first.url).toBe(
      // URLSearchParams encodes the csv comma; express decodes it server-side.
      `/api/events?documents=${DOC_ID}%2C${OTHER_DOC_ID}`,
    );
    expect(new Headers(first.init.headers).get('Authorization')).toBe(
      'Bearer tree-token',
    );

    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = lastFetchCall(1);
    expect(second.url).toBe(
      `/api/events?documents=${DOC_ID}%2C${OTHER_DOC_ID}&afterEventSeq=5`,
    );
    expect(new Headers(second.init.headers).get('Authorization')).toBe(
      'Bearer tree-token',
    );

    controller.abort();
    await expect(subscription).resolves.toBeUndefined();
    expect(messages.map((message) => message.eventSeq)).toEqual([5, 6]);
  });

  it('uses explicit recipient credentials without substituting another binding token', async () => {
    setApiAccessToken('other-recipient-token');
    fetchMock.mockResolvedValueOnce(sseResponse([': ready\n\n']));
    const controller = new AbortController();
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID],
      accessToken: 'bound-recipient-token',
      onMessage: () => {},
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(new Headers(lastFetchCall(0).init.headers).get('Authorization')).toBe('Bearer bound-recipient-token');
    controller.abort();
    await expect(subscription).resolves.toBeUndefined();
  });

  it('refreshes a recipient projection when the server closes its stream', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([': ready\n\n']));
    const controller = new AbortController();
    const onDisconnect = vi.fn();
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID],
      onMessage: () => {},
      onDisconnect,
      signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(subscription).resolves.toBeUndefined();
  });

  it('forwards the stream ready callback', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse([': ready\n\n']));

    const controller = new AbortController();
    const onReady = vi.fn();
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID],
      onMessage: () => {},
      onReady,
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(onReady).toHaveBeenCalledTimes(1);

    controller.abort();
    await expect(subscription).resolves.toBeUndefined();
  });

  it('stops without reconnecting when aborted mid-stream', async () => {
    const {response, wasCanceled} = openStreamResponse(
      `id: 5\ndata: ${eventData(7)}\n\n`,
    );
    fetchMock.mockResolvedValueOnce(response);

    const controller = new AbortController();
    const messages: TreeStreamMessage[] = [];
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID],
      onMessage: (message) => messages.push(message),
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(messages).toHaveLength(1);

    controller.abort();
    await expect(subscription).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(wasCanceled()).toBe(true);
  });

  it('resumes an opaque cursor and falls back to a fresh snapshot after a rejected cursor', async () => {
    fetchMock
      .mockResolvedValueOnce(sseResponse(['event: tree.invalidated\nid: opaque_cursor\ndata: {"type":"tree.invalidated","cursor":"opaque_cursor"}\n\n']))
      .mockResolvedValueOnce(new Response(JSON.stringify({code: 'InvalidRequest'}), {status: 400}))
      .mockResolvedValueOnce(sseResponse([': ready\n\n']));
    const controller = new AbortController();
    const errors: string[] = [];
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID], onMessage: () => {}, onError: (message) => errors.push(message), signal: controller.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(lastFetchCall(1).url).toContain('afterEventSeq=opaque_cursor');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(lastFetchCall(2).url).toBe(`/api/events?documents=${DOC_ID}`);
    expect(errors.join(' ')).toHaveLength(0);
    controller.abort();
    await expect(subscription).resolves.toBeUndefined();
  });

  it('bounds reconnect errors without leaking response detail', async () => {
    fetchMock.mockResolvedValue(new Response('secret bearer content '.repeat(100), {status: 503}));
    const controller = new AbortController();
    const errors: string[] = [];
    const subscription = subscribeTreeEvents({documentIds: [DOC_ID], onMessage: () => {}, onError: (message) => errors.push(message), signal: controller.signal});
    await vi.advanceTimersByTimeAsync(0);
    expect(errors[0]).toMatch(/ reconnecting/i);
    expect(errors[0]!.length).toBeLessThan(200);
    expect(errors[0]).not.toContain('secret');
    controller.abort();
    await expect(subscription).resolves.toBeUndefined();
  });

  it('backs off between failed connections up to five seconds', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));
    const controller = new AbortController();
    const subscription = subscribeTreeEvents({
      documentIds: [DOC_ID],
      onMessage: () => {},
      signal: controller.signal,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(6);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(7);

    controller.abort();
    await expect(subscription).resolves.toBeUndefined();

    expect(new Headers(lastFetchCall(0).init.headers).has('Authorization')).toBe(
      false,
    );
  });
});
