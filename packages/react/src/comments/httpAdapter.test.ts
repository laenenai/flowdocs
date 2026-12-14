import {describe, expect, it, vi} from 'vitest';
import {CommentsApiError, createHttpCommentsAdapter} from './httpAdapter';
import type {CommentEvent, CommentThread} from './types';

const thread: CommentThread = {
  id: 'thread-1',
  documentId: 'doc-1',
  quote: 'quoted text',
  body: 'A comment',
  author: {id: 'alice', name: 'Alice', color: '#2563eb'},
  anchor: {kind: 'text'},
  resolved: false,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  replies: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

/** Lets the subscribe loop's microtask chain (fetch → read → parse) settle. */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('createHttpCommentsAdapter', () => {
  it('calls the documented endpoints with auth headers', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer token');
      const url = String(input);
      if (url.endsWith('/comments') && (init?.method ?? 'GET') === 'GET') {
        return json({threads: [thread]});
      }
      if (url.endsWith('/comments') && init?.method === 'POST') {
        return json({thread}, 201);
      }
      if (url.endsWith('/replies')) {
        return json({thread}, 201);
      }
      if (url.endsWith('/thread-1') && init?.method === 'PATCH') {
        return json({thread: {...thread, resolved: true}});
      }
      if (url.endsWith('/thread-1') && init?.method === 'DELETE') {
        return new Response(null, {status: 204});
      }
      return json({error: 'not found'}, 404);
    });

    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com/',
      fetch: fetchMock as typeof fetch,
      headers: {Authorization: 'Bearer token'},
    });

    await expect(adapter.list('doc-1')).resolves.toEqual([thread]);
    await expect(
      adapter.create('doc-1', {
        id: 'thread-1',
        quote: 'quoted text',
        body: 'A comment',
        author: {id: 'alice', name: 'Alice'},
      }),
    ).resolves.toEqual(thread);
    await expect(
      adapter.reply('doc-1', 'thread-1', {
        body: 'A reply',
        author: {id: 'bob', name: 'Bob'},
      }),
    ).resolves.toEqual(thread);
    await expect(
      adapter.setResolved('doc-1', 'thread-1', true),
    ).resolves.toMatchObject({resolved: true});
    await expect(
      adapter.remove('doc-1', 'thread-1'),
    ).resolves.toBeUndefined();

    expect(calls).toEqual([
      'GET https://comments.example.com/api/documents/doc-1/comments',
      'POST https://comments.example.com/api/documents/doc-1/comments',
      'POST https://comments.example.com/api/documents/doc-1/comments/thread-1/replies',
      'PATCH https://comments.example.com/api/documents/doc-1/comments/thread-1',
      'DELETE https://comments.example.com/api/documents/doc-1/comments/thread-1',
    ]);
  });

  it('follows every thread and reply cursor instead of silently truncating comments', async () => {
    const threads = Array.from({length: 51},(_, index) => ({...thread,id: `thread-${index}`,replies: []}));
    const replies = Array.from({length: 101},(_, index) => ({
      id: `reply-${index}`,threadId: 'thread-0',body: `Reply ${index}`,
      author: {id: 'bob',name: 'Bob'},createdAt: thread.createdAt,
    }));
    const calls: string[] = [];
    const controller = new AbortController();
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async (input: RequestInfo | URL,init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push(`${url.pathname}?${url.searchParams.toString()}`);
        expect(init?.signal).toBe(controller.signal);
        if (url.pathname.endsWith('/comments/thread-0/replies')) {
          expect(url.searchParams.get('cursor')).toBe('100');
          return json({replies: replies.slice(100),nextCursor: null});
        }
        const cursor = Number(url.searchParams.get('cursor') ?? 0);
        const page = threads.slice(cursor,cursor+50).map((item) => item.id === 'thread-0' && cursor === 0
          ? {...item,replies: replies.slice(0,100),nextReplyCursor: 100}
          : item);
        return json({threads: page,nextCursor: cursor+50 < threads.length ? cursor+50 : null});
      }) as typeof fetch,
    });

    const result = await adapter.list('doc-1',controller.signal);
    expect(result.map((item) => item.id)).toEqual(threads.map((item) => item.id));
    expect(result[0]?.replies.map((item) => item.id)).toEqual(replies.map((item) => item.id));
    expect(result.every((item) => !('nextReplyCursor' in item))).toBe(true);
    expect(calls).toEqual([
      '/api/documents/doc-1/comments?',
      '/api/documents/doc-1/comments?cursor=50',
      '/api/documents/doc-1/comments/thread-0/replies?cursor=100',
    ]);
  });

  it('sends image anchor fields and an empty quote for image threads', async () => {
    let createdBody: unknown;
    const imageThread: CommentThread = {
      ...thread,
      id: 'thread-image',
      quote: '',
      anchor: {kind: 'image', assetId: 'asset-1', x: 0.25, y: 0.6},
    };
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        createdBody = JSON.parse(String(init?.body));
        return json({thread: imageThread}, 201);
      }) as typeof fetch,
    });

    await expect(
      adapter.create('doc-1', {
        id: 'thread-image',
        quote: '',
        body: 'Pin',
        author: {id: 'alice', name: 'Alice'},
        assetId: 'asset-1',
        x: 0.25,
        y: 0.6,
        blockId: 'block-1',
      }),
    ).resolves.toEqual(imageThread);

    expect(createdBody).toEqual({
      id: 'thread-image',
      quote: '',
      body: 'Pin',
      author: {id: 'alice', name: 'Alice'},
      assetId: 'asset-1',
      x: 0.25,
      y: 0.6,
      blockId: 'block-1',
    });
  });

  it('preserves valid PDF anchors and drops malformed anchor fixtures', async () => {
    const pdfThread = {
      ...thread,
      id: 'thread-pdf',
      quote: 'PDF quote',
      anchor: {
        kind: 'pdf',
        assetId: '33333333-3333-4333-8333-333333333333',
        annotationId: 'annotation-1',
        page: 3,
      },
    };
    const malformedPage = {
      ...pdfThread,
      id: 'thread-pdf-fractional-page',
      anchor: {...pdfThread.anchor, page: 1.5},
    };
    const missingAnnotation = {
      ...pdfThread,
      id: 'thread-pdf-missing-annotation',
      anchor: {kind: 'pdf', assetId: pdfThread.anchor.assetId, page: 3},
    };
    const unknownAnchor = {
      ...thread,
      id: 'thread-unknown-anchor',
      anchor: {kind: 'video', assetId: 'asset-1'},
    };
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async () => json({
        threads: [thread, pdfThread, malformedPage, missingAnnotation, unknownAnchor],
      })) as typeof fetch,
    });

    await expect(adapter.list('doc-1')).resolves.toEqual([thread, pdfThread]);
  });

  it('surfaces API errors with status and message', async () => {
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async () =>
        json({error: 'Not allowed'}, 403)) as typeof fetch,
    });

    await expect(adapter.list('doc-1')).rejects.toMatchObject({
      name: 'CommentsApiError',
      status: 403,
      message: 'Not allowed',
    } satisfies Partial<CommentsApiError>);
  });

  it('parses comments events and stops on abort', async () => {
    const body = new ReadableStream<Uint8Array>({start(c) {
      c.enqueue(new TextEncoder().encode('event: comments\ndata: {"documentId":"d","threadId":"t","kind":"created","at":"now"}\n\n'));
      c.close();
    }});
    let calledUrl = '';
    let calledAuthorization = '';
    let calledSignal: AbortSignal | null | undefined;
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      headers: {Authorization: 'Bearer token'},
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calledUrl = String(input);
        calledAuthorization =
          new Headers(init?.headers).get('authorization') ?? '';
        calledSignal = init?.signal;
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        });
      }) as typeof fetch,
    });

    const events: CommentEvent[] = [];
    const off = adapter.subscribe!('d', (e) => events.push(e));
    await tick();
    expect(calledUrl).toBe(
      'https://comments.example.com/api/documents/d/comments/events',
    );
    expect(calledAuthorization).toBe('Bearer token');
    expect(events[0]?.kind).toBe('created');
    off();
    expect(calledSignal?.aborted).toBe(true);
  });

  it('sends subscribe requests with auth headers from the headers function', async () => {
    const body = new ReadableStream<Uint8Array>({start(c) {
      c.close();
    }});
    let authorization = '';
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      headers: () => Promise.resolve({Authorization: 'Bearer dynamic'}),
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        authorization = new Headers(init?.headers).get('authorization') ?? '';
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        });
      }) as typeof fetch,
    });

    const off = adapter.subscribe!('d', () => {});
    await tick();
    off();
    expect(authorization).toBe('Bearer dynamic');
  });

  it('ignores comment lines, other events, and malformed data', async () => {
    const body = new ReadableStream<Uint8Array>({start(c) {
      const encoder = new TextEncoder();
      c.enqueue(encoder.encode(': connected\n\n'));
      c.enqueue(encoder.encode(': heartbeat\n\n'));
      // One frame split across chunks must be buffered until it terminates.
      c.enqueue(encoder.encode('event: comments\nda'));
      c.enqueue(encoder.encode('ta: {"documentId":"d","threadId":"t","kind":"updated","at":"now","annotationId":"a"}\n\n'));
      c.enqueue(encoder.encode('event: other\ndata: {}\n\n'));
      c.enqueue(encoder.encode('event: comments\ndata: not json\n\n'));
      c.enqueue(encoder.encode('event: comments\ndata: {"documentId":"d","threadId":"t","kind":"bogus","at":"now"}\n\n'));
      c.close();
    }});
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        })) as typeof fetch,
    });

    const events: CommentEvent[] = [];
    const off = adapter.subscribe!('d', (e) => events.push(e));
    await tick();
    expect(events).toEqual([
      {documentId: 'd', threadId: 't', kind: 'updated', at: 'now', annotationId: 'a'},
    ]);
    off();
  });

  it('stops delivering events after the unsubscribe aborts the stream', async () => {
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({start(c) {
      stream = c;
    }});
    let fetchSignal: AbortSignal | null | undefined;
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchSignal = init?.signal;
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        });
      }) as typeof fetch,
    });

    const events: CommentEvent[] = [];
    const off = adapter.subscribe!('d', (e) => events.push(e));
    await tick();
    stream!.enqueue(new TextEncoder().encode('event: comments\ndata: {"documentId":"d","threadId":"t1","kind":"created","at":"now"}\n\n'));
    await tick();
    expect(events.map((e) => e.threadId)).toEqual(['t1']);

    off();
    expect(fetchSignal?.aborted).toBe(true);
    stream!.enqueue(new TextEncoder().encode('event: comments\ndata: {"documentId":"d","threadId":"t2","kind":"created","at":"now"}\n\n'));
    await tick();
    await tick();
    expect(events.map((e) => e.threadId)).toEqual(['t1']);
  });

  it('aborts the stream when the caller signal aborts', async () => {
    const controller = new AbortController();
    let fetchSignal: AbortSignal | null | undefined;
    const body = new ReadableStream<Uint8Array>({start(c) {
      c.close();
    }});
    const adapter = createHttpCommentsAdapter({
      baseUrl: 'https://comments.example.com',
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchSignal = init?.signal;
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        });
      }) as typeof fetch,
    });

    const off = adapter.subscribe!('d', () => {}, controller.signal);
    await tick();
    expect(fetchSignal?.aborted).toBe(false);
    controller.abort();
    await tick();
    expect(fetchSignal?.aborted).toBe(true);
    off();
  });
});
