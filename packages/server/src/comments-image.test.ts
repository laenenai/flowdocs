import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn(),connect: vi.fn(),release: vi.fn()}));

vi.mock('./db.js', () => ({
  pool: {query: mocks.query,connect: mocks.connect},
}));

import {createCommentThread, listCommentReplyPage, listCommentThreadPage, listCommentThreads} from './comments-db.js';

const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const ASSET_ID = '33333333-3333-4333-8333-333333333333';

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'thread-1',
    document_id: DOCUMENT_ID,
    quote: '',
    body: 'Pin',
    author_id: 'user_1',
    author_name: 'Ada Lovelace',
    author_color: null,
    anchor_kind: 'text',
    asset_id: null,
    asset_x: null,
    asset_y: null,
    resolved: false,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
    replies: [],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.query.mockReset();
  mocks.connect.mockReset();
  mocks.connect.mockResolvedValue({query: mocks.query,release: mocks.release});
});

describe('comment cursor pages', () => {
  it('reads 50 threads with a bounded look-ahead and reports the next cursor', async () => {
    mocks.query.mockImplementation(async (sql: string) => ({rows: sql.includes('OFFSET $2')
      ? Array.from({length: 51},(_, index) => row({id: `thread-${index}`}))
      : []}));
    const page = await listCommentThreadPage(DOCUMENT_ID,50);
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toBe(100);
    const [sql,params] = mocks.query.mock.calls.find((call) => String(call[0]).includes('OFFSET $2'))!;
    expect(sql).toContain('OFFSET $2');
    expect(sql).toContain('LIMIT 51');
    expect(params).toEqual([DOCUMENT_ID,50]);
  });

  it('reads 100 replies with stable ordering and a separate next cursor', async () => {
    mocks.query.mockImplementation(async (sql: string) => ({rows: sql.includes('OFFSET $3')
      ? Array.from({length: 101},(_, index) => ({
        id: `reply-${index}`,thread_id: 'thread-1',body: 'reply',author_id: 'user_1',author_name: 'Ada',author_color: null,created_at: new Date(),
      }))
      : []}));
    const page = await listCommentReplyPage(DOCUMENT_ID,'thread-1',100);
    expect(page.items).toHaveLength(100);
    expect(page.nextCursor).toBe(200);
    const [sql,params] = mocks.query.mock.calls.find((call) => String(call[0]).includes('OFFSET $3'))!;
    expect(sql).toContain('JOIN comment_threads');
    expect(sql).toContain('OFFSET $3');
    expect(params).toEqual([DOCUMENT_ID,'thread-1',100]);
  });
});

describe('comment anchor DB mapping', () => {
  it('maps legacy text rows to a text anchor', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});

    const threads = await listCommentThreads(DOCUMENT_ID);

    expect(threads).toHaveLength(1);
    expect(threads[0]?.anchor).toEqual({kind: 'text'});
  });

  it('reads rows created before the anchor columns existed as text', async () => {
    // A very old row may not even carry the columns in its result shape.
    mocks.query.mockResolvedValueOnce({
      rows: [
        row({
          anchor_kind: undefined,
          asset_id: undefined,
          asset_x: undefined,
          asset_y: undefined,
        }),
      ],
    });

    const threads = await listCommentThreads(DOCUMENT_ID);

    expect(threads[0]?.anchor).toEqual({kind: 'text'});
  });

  it('maps image rows to normalized image coordinates', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [
        row({
          anchor_kind: 'image',
          asset_id: ASSET_ID,
          asset_x: 0.25,
          asset_y: 0.75,
          body: 'Pin here',
          quote: '',
          replies: [
            {
              author: {color: '#2563eb', id: 'user_2', name: 'Grace'},
              body: 'Reply',
              createdAt: '2026-01-02T00:00:00.000Z',
              id: 'reply-1',
              threadId: 'thread-1',
            },
          ],
        }),
      ],
    });

    const threads = await listCommentThreads(DOCUMENT_ID);

    expect(threads[0]?.anchor).toEqual({
      assetId: ASSET_ID,
      kind: 'image',
      x: 0.25,
      y: 0.75,
    });
    expect(threads[0]?.replies).toEqual([
      {
        author: {color: '#2563eb', id: 'user_2', name: 'Grace'},
        body: 'Reply',
        createdAt: '2026-01-02T00:00:00.000Z',
        id: 'reply-1',
        threadId: 'thread-1',
      },
    ]);
  });

  it('inserts image anchor columns for image threads', async () => {
    mocks.query
      .mockResolvedValueOnce({rowCount: 1, rows: []})
      .mockResolvedValueOnce({
        rows: [
          row({
            anchor_kind: 'image',
            asset_id: ASSET_ID,
            asset_x: 0.25,
            asset_y: 0.75,
            body: 'Pin',
          }),
        ],
      });

    const thread = await createCommentThread(DOCUMENT_ID, {
      assetId: ASSET_ID,
      author: {id: 'user_1', name: 'Ada Lovelace'},
      body: 'Pin',
      id: 'thread-1',
      quote: '',
      x: 0.25,
      y: 0.75,
    });

    expect(mocks.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('INSERT INTO comment_threads'),
      [
        'thread-1',
        DOCUMENT_ID,
        '',
        'Pin',
        'user_1',
        'Ada Lovelace',
        null,
        'image',
        ASSET_ID,
        0.25,
        0.75,
        null,
        null,
        null,
      ],
    );
    expect(thread.anchor).toEqual({
      assetId: ASSET_ID,
      kind: 'image',
      x: 0.25,
      y: 0.75,
    });
  });

  it('inserts text anchor columns for legacy text threads', async () => {
    mocks.query
      .mockResolvedValueOnce({rowCount: 1, rows: []})
      .mockResolvedValueOnce({
        rows: [row({body: 'hello', quote: 'hello'})],
      });

    const thread = await createCommentThread(DOCUMENT_ID, {
      author: {id: 'user_1', name: 'Ada Lovelace'},
      body: 'hello',
      id: 'thread-1',
      quote: 'hello',
    });

    expect(mocks.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('INSERT INTO comment_threads'),
      [
        'thread-1',
        DOCUMENT_ID,
        'hello',
        'hello',
        'user_1',
        'Ada Lovelace',
        null,
        'text',
        null,
        null,
        null,
        null,
        null,
        null,
      ],
    );
    expect(thread.anchor).toEqual({kind: 'text'});
  });

  it('refuses an image thread without both coordinates', async () => {
    await expect(
      createCommentThread(DOCUMENT_ID, {
        assetId: ASSET_ID,
        author: {id: 'user_1', name: 'Ada Lovelace'},
        body: 'Pin',
        id: 'thread-1',
        quote: '',
        x: 0.25,
      }),
    ).rejects.toThrow('Image anchor requires both x and y coordinates');

    expect(mocks.query).not.toHaveBeenCalled();
  });
});
