import {describe, expect, it, vi} from 'vitest';
import {CommentsApiError, createHttpCommentsAdapter} from './httpAdapter';
import type {CommentThread} from './types';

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
});
