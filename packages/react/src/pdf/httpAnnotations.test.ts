import {describe, expect, it, vi} from 'vitest';
import {CommentsApiError} from '../comments/httpAdapter';
import type {PdfAnnotation} from 'flowdoc-pdf/core';
import {
  createHttpPdfAnnotationsAdapter,
  PdfAnnotationsAdapterError,
} from './httpAnnotations';

const baseUrl = 'https://flowdoc.example.com/api/documents/doc-1';
const collectionUrl = `${baseUrl}/assets/asset-1/annotations`;

const annotation: PdfAnnotation = {
  id: 'annotation-1',
  assetId: 'asset-1',
  page: 2,
  kind: 'highlight',
  geometry: {quads: [{x: 10, y: 20, w: 100, h: 12}]},
  quote: 'selected text',
  style: {color: '#ffff00'},
  authorId: 'alice',
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

function validCreateInput(): Omit<PdfAnnotation, 'id' | 'createdAt' | 'updatedAt'> {
  return {
    assetId: annotation.assetId,
    page: annotation.page,
    kind: annotation.kind,
    geometry: annotation.geometry,
    quote: annotation.quote,
    style: annotation.style,
    authorId: annotation.authorId,
  };
}

/** Lets a mock stream's fetch/read/decoding microtasks settle. */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('createHttpPdfAnnotationsAdapter', () => {
  it('lists, creates, updates, and deletes with static bearer headers and validated bodies', async () => {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const url = String(input);
      calls.push(`${method} ${url}`);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer static');
      if (init?.body !== undefined) {
        bodies.push(JSON.parse(String(init.body)));
        expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
      }
      if (method === 'GET' && url === collectionUrl) {
        return json({annotations: [annotation]});
      }
      if (method === 'POST' && url === collectionUrl) {
        return json(annotation, 201);
      }
      if (method === 'PATCH' && url === `${collectionUrl}/${annotation.id}`) {
        return json({...annotation, quote: 'revised quote'});
      }
      if (method === 'DELETE' && url === `${collectionUrl}/${annotation.id}`) {
        return new Response(null, {status: 204});
      }
      return json({error: 'not found'}, 404);
    });
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl: `${baseUrl}/`,
      fetch: fetchMock as typeof fetch,
      headers: {Authorization: 'Bearer static'},
    });

    await expect(adapter.list('asset-1')).resolves.toEqual([annotation]);
    const input = {
      assetId: annotation.assetId,
      page: annotation.page,
      kind: annotation.kind,
      geometry: annotation.geometry,
      quote: annotation.quote,
      style: annotation.style,
      authorId: annotation.authorId,
    };
    await expect(adapter.create(input)).resolves.toEqual(annotation);
    await expect(
      adapter.update(annotation.id, {quote: 'revised quote'}),
    ).resolves.toEqual({...annotation, quote: 'revised quote'});
    await expect(adapter.delete(annotation.id)).resolves.toBeUndefined();

    expect(calls).toEqual([
      `GET ${collectionUrl}`,
      `POST ${collectionUrl}`,
      `PATCH ${collectionUrl}/${annotation.id}`,
      `DELETE ${collectionUrl}/${annotation.id}`,
    ]);
    expect(bodies).toEqual([input, {quote: 'revised quote'}]);
  });

  it('resolves bearer headers from a function for each request', async () => {
    const authorization: Array<string | null> = [];
    let calls = 0;
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      headers: () => {
        calls += 1;
        return Promise.resolve({Authorization: `Bearer dynamic-${calls}`});
      },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        authorization.push(new Headers(init?.headers).get('authorization'));
        return json({annotations: []});
      }) as typeof fetch,
    });

    await adapter.list('asset-1');
    await adapter.list('asset-1');

    expect(authorization).toEqual(['Bearer dynamic-1', 'Bearer dynamic-2']);
    expect(calls).toBe(2);
  });

  it('surfaces a 403 as a CommentsApiError with its status and body', async () => {
    const body = {error: 'Not allowed'};
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: (async () => json(body, 403)) as typeof fetch,
    });

    const pending = adapter.list('asset-1');
    await expect(pending).rejects.toBeInstanceOf(CommentsApiError);
    await expect(pending).rejects.toMatchObject({
      name: 'CommentsApiError',
      status: 403,
      message: 'Not allowed',
      body,
    } satisfies Partial<CommentsApiError>);
  });

  it('rejects a malformed annotation instead of returning it', async () => {
    const malformed = {
      annotations: [{...annotation, geometry: {quads: [{x: 10, y: 20, w: 100}]}}],
    };
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: (async () => json(malformed)) as typeof fetch,
    });

    await expect(adapter.list('asset-1')).rejects.toMatchObject({
      name: 'CommentsApiError',
      status: 502,
    } satisfies Partial<CommentsApiError>);
  });

  it('rejects an invalid create body without calling fetch', async () => {
    const fetchMock = vi.fn(async () => json(annotation, 201));
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: fetchMock as typeof fetch,
    });

    await expect(adapter.create({
      assetId: annotation.assetId,
      page: -1,
      kind: annotation.kind,
      geometry: annotation.geometry,
      quote: annotation.quote,
      style: annotation.style,
      authorId: annotation.authorId,
    })).rejects.toThrow('page must be a non-negative integer');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects with the caller abort reason', async () => {
    const controller = new AbortController();
    const reason = new Error('viewer closed');
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: ((_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>(
        (_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {once: true});
        },
      )) as typeof fetch,
    });

    const pending = adapter.list('asset-1', controller.signal);
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it('rejects pre-aborted list calls before resolving headers or fetching', async () => {
    const controller = new AbortController();
    const reason = new Error('already closed');
    controller.abort(reason);
    const headers = vi.fn(() => ({Authorization: 'Bearer unused'}));
    const fetchMock = vi.fn(async () => json({annotations: []}));
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      headers,
      fetch: fetchMock as typeof fetch,
    });

    await expect(adapter.list('asset-1', controller.signal)).rejects.toBe(reason);
    expect(headers).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('surfaces a direct HTTP 404 as a typed error with its status', async () => {
    const body = {error: 'PDF annotation not found'};
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: (async () => json(body, 404)) as typeof fetch,
    });

    const pending = adapter.list('asset-1');
    await expect(pending).rejects.toBeInstanceOf(CommentsApiError);
    await expect(pending).rejects.toMatchObject({
      name: 'CommentsApiError',
      status: 404,
      message: 'PDF annotation not found',
      body,
    } satisfies Partial<CommentsApiError>);
  });

  it('rejects unknown update and delete with a typed routing error and no fetch', async () => {
    const fetchMock = vi.fn(async () => json(annotation));
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: fetchMock as typeof fetch,
    });

    const unknownUpdate = adapter.update('unknown', {quote: 'revised'});
    await expect(unknownUpdate).rejects.toBeInstanceOf(PdfAnnotationsAdapterError);
    await expect(unknownUpdate).rejects.toMatchObject({
      name: 'PdfAnnotationsAdapterError',
      code: 'unknown-annotation',
    });
    const unknownDelete = adapter.delete('unknown');
    await expect(unknownDelete).rejects.toBeInstanceOf(PdfAnnotationsAdapterError);
    await expect(unknownDelete).rejects.toMatchObject({
      name: 'PdfAnnotationsAdapterError',
      code: 'unknown-annotation',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a create response for another asset and does not cache its association', async () => {
    const wrongAsset = {...annotation, assetId: 'asset-2'};
    const fetchMock = vi.fn(async () => json(wrongAsset, 201));
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: fetchMock as typeof fetch,
    });

    await expect(adapter.create(validCreateInput())).rejects.toMatchObject({
      name: 'CommentsApiError',
      status: 502,
    } satisfies Partial<CommentsApiError>);
    await expect(adapter.delete(annotation.id)).rejects.toMatchObject({
      name: 'PdfAnnotationsAdapterError',
      code: 'unknown-annotation',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a different id', {...annotation, id: 'annotation-2'}],
    ['a different asset', {...annotation, assetId: 'asset-2'}],
  ])('rejects an update response with %s and does not cache it', async (_name, response) => {
    const fetchMock = vi.fn(async () => json(response));
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: fetchMock as typeof fetch,
    });

    await expect(adapter.update(annotation.id, {
      assetId: annotation.assetId,
      quote: 'revised',
    })).rejects.toMatchObject({
      name: 'CommentsApiError',
      status: 502,
    } satisfies Partial<CommentsApiError>);
    await expect(adapter.delete(response.id)).rejects.toMatchObject({
      name: 'PdfAnnotationsAdapterError',
      code: 'unknown-annotation',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe.each(['create', 'update'] as const)('%s response validation', (operation) => {
    it.each([
      ['a missing id', {...annotation, id: undefined}],
      ['a mistyped assetId', {...annotation, assetId: 7}],
      ['an unknown kind', {...annotation, kind: 'squiggle'}],
      ['a fractional page', {...annotation, page: 1.5}],
      ['a missing createdAt', {...annotation, createdAt: undefined}],
      ['a mistyped updatedAt', {...annotation, updatedAt: 123}],
    ])('rejects %s as malformed', async (_name, response) => {
      const fetchMock = vi.fn(async () => json(response, operation === 'create' ? 201 : 200));
      const adapter = createHttpPdfAnnotationsAdapter({
        baseUrl,
        fetch: fetchMock as typeof fetch,
      });

      const pending = operation === 'create'
        ? adapter.create(validCreateInput())
        : adapter.update(annotation.id, {
            assetId: annotation.assetId,
            quote: 'revised',
          });
      await expect(pending).rejects.toMatchObject({
        name: 'CommentsApiError',
        status: 502,
      } satisfies Partial<CommentsApiError>);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it('parses multiple comments SSE frames and ignores comments, other events, and malformed data', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({start(controller) {
      controller.enqueue(encoder.encode(': connected\n\n'));
      controller.enqueue(encoder.encode(
        'event: comments\ndata: {"annotationId":"annotation-1","kind":"created"}\n\n',
      ));
      controller.enqueue(encoder.encode(
        'event: comments\ndata: {"kind":"updated"}\n\n',
      ));
      controller.enqueue(encoder.encode('event: comments\ndata: not-json\n\n'));
      controller.enqueue(encoder.encode(
        'event: other\ndata: {"annotationId":"annotation-2","kind":"updated"}\n\n',
      ));
      controller.enqueue(encoder.encode('event: comments\nda'));
      controller.enqueue(encoder.encode(
        'ta: {"annotationId":"annotation-2","kind":"updated"}\n\n',
      ));
      controller.enqueue(encoder.encode(
        'event: comments\ndata: {"annotationId":"annotation-3","kind":"deleted"}\n\n',
      ));
    }});
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(`${baseUrl}/comments/events`);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer stream-token');
      expect(headers.get('accept')).toBe('text/event-stream');
      return new Response(body, {
        status: 200,
        headers: {'content-type': 'text/event-stream'},
      });
    });
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      headers: {Authorization: 'Bearer stream-token'},
      fetch: fetchMock as typeof fetch,
    });
    const events: Array<{annotationId: string; kind: string}> = [];

    const off = adapter.subscribe!('asset-1', (event) => events.push(event));
    await tick();
    off();

    expect(events).toEqual([
      {annotationId: 'annotation-1', kind: 'created'},
      {annotationId: 'annotation-2', kind: 'updated'},
      {annotationId: 'annotation-3', kind: 'deleted'},
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the stream and stops delivery on an idempotent unsubscribe', async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let fetchSignal: AbortSignal | null | undefined;
    const body = new ReadableStream<Uint8Array>({start(controller) {
      stream = controller;
    }});
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        fetchSignal = init?.signal;
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        });
      }) as typeof fetch,
    });
    const events: Array<{annotationId: string; kind: string}> = [];
    const off = adapter.subscribe!('asset-1', (event) => events.push(event));
    await tick();
    stream!.enqueue(encoder.encode(
      'event: comments\ndata: {"annotationId":"before-off","kind":"created"}\n\n',
    ));
    await tick();
    expect(events).toEqual([{annotationId: 'before-off', kind: 'created'}]);

    off();
    off();
    expect(fetchSignal?.aborted).toBe(true);
    stream!.enqueue(encoder.encode(
      'event: comments\ndata: {"annotationId":"after-off","kind":"created"}\n\n',
    ));
    await tick();

    expect(events).toEqual([{annotationId: 'before-off', kind: 'created'}]);
  });

  it('returns a no-op without resolving headers or fetching when pre-aborted', () => {
    const controller = new AbortController();
    controller.abort();
    const headers = vi.fn(() => ({Authorization: 'Bearer unused'}));
    const fetchMock = vi.fn(async () => json({}));
    const adapter = createHttpPdfAnnotationsAdapter({
      baseUrl,
      headers,
      fetch: fetchMock as typeof fetch,
    });

    const off = adapter.subscribe!('asset-1', () => {}, controller.signal);
    off();

    expect(headers).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reconnects after a stream error and cancels a pending retry on unsubscribe', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const fetchMock = vi.fn(async () => {
        calls += 1;
        const body = new ReadableStream<Uint8Array>({start(controller) {
          if (calls === 1) controller.error(new Error('stream dropped'));
        }});
        return new Response(body, {
          status: 200,
          headers: {'content-type': 'text/event-stream'},
        });
      });
      const adapter = createHttpPdfAnnotationsAdapter({
        baseUrl,
        fetch: fetchMock as typeof fetch,
      });

      const off = adapter.subscribe!('asset-1', () => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      off();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
