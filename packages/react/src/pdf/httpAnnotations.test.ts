import {describe, expect, it, vi} from 'vitest';
import {CommentsApiError} from '../comments/httpAdapter';
import type {PdfAnnotation} from './annotations';
import {createHttpPdfAnnotationsAdapter} from './httpAnnotations';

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
});
