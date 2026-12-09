import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {afterAll, afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {pool} from './db.js';
import {
  addCommentReply,
  createCommentThread,
  deleteCommentThread,
  getCommentThread,
  setCommentResolved,
} from './comments-db.js';
import * as commentEvents from './comment-events.js';
import {commentEventPublishFailures} from './metrics.js';

const actor = {color: '#2563eb', id: 'commenter-1', name: 'Ada'};

async function createDocument(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'Comments')`,
    [id, `comments-test/${id}`],
  );
  return id;
}

// The shared pool serves every describe in this file, so it is torn down
// once after all of them (and is safe to end unused when the suite skips).
afterAll(async () => {
  await pool.end();
});

describe.skipIf(!TEST_DATABASE_URL)('comments without blocking', () => {

  it('stores a comment thread block_id and resolves/deletes it normally', async () => {
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
        blockId: 'block-1',
      });
      expect(thread).toMatchObject({
        documentId,
        blockId: 'block-1',
        resolved: false,
      });
      expect(thread).not.toHaveProperty('blocking');

      const resolved = await setCommentResolved({
        documentId,
        threadId: thread.id,
        resolved: true,
        actor,
      });
      expect(resolved?.resolved).toBe(true);

      await expect(
        deleteCommentThread({documentId, threadId: thread.id, actor}),
      ).resolves.toBe(true);
      await expect(getCommentThread(documentId, thread.id)).resolves.toBeNull();
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('leaves the block association null when none is supplied', async () => {
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'General note',
        body: 'No block',
        author: actor,
      });
      expect(thread.blockId).toBeNull();
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('returns false deleting a missing thread and null for another document', async () => {
    const documentId = await createDocument();
    try {
      await expect(
        deleteCommentThread({documentId, threadId: 'missing', actor}),
      ).resolves.toBe(false);
      await expect(getCommentThread(documentId, 'missing')).resolves.toBeNull();
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });
});

describe.skipIf(!TEST_DATABASE_URL)('comment change notifications', () => {
  beforeEach(() => {
    commentEventPublishFailures.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function spyOnNotify() {
    return vi
      .spyOn(commentEvents, 'notifyCommentChanged')
      .mockImplementation(() => Promise.resolve());
  }

  async function publishFailures(): Promise<number> {
    const metric = await commentEventPublishFailures.get();
    return metric.values.reduce((total, entry) => total + entry.value, 0);
  }

  it('publishes exactly one created event after a thread insert', async () => {
    const notify = spyOnNotify();
    const documentId = await createDocument();
    try {
      const id = randomUUID();
      await createCommentThread(documentId, {
        id,
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      expect(notify).toHaveBeenCalledTimes(1);
      const [event, client] = notify.mock.calls[0]!;
      expect(event).toEqual({
        documentId,
        threadId: id,
        kind: 'created',
        at: expect.any(String),
      });
      expect(Number.isNaN(Date.parse(event.at))).toBe(false);
      // The insert ran on the pool, so the publish rides the same pool.
      expect(client).toBe(pool);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('includes the annotation id on every PDF thread event', async () => {
    const notify = spyOnNotify();
    const documentId = await createDocument();
    const annotationId = 'annotation-pdf-events';
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'PDF quote',
        body: 'PDF comment',
        author: actor,
        assetId: randomUUID(),
        annotationId,
        page: 3,
      });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0]?.[0]).toEqual({
        documentId,
        threadId: thread.id,
        kind: 'created',
        at: expect.any(String),
        annotationId,
      });

      async function expectEvent(
        kind: 'updated' | 'deleted',
        mutate: () => Promise<unknown>,
      ): Promise<void> {
        notify.mockClear();
        await mutate();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]?.[0]).toEqual({
          documentId,
          threadId: thread.id,
          kind,
          at: expect.any(String),
          annotationId,
        });
      }

      await expectEvent('updated', () => addCommentReply(documentId, thread.id, {
        id: randomUUID(),
        body: 'PDF reply',
        author: actor,
      }));
      await expectEvent('updated', () => setCommentResolved({
        documentId,
        threadId: thread.id,
        resolved: true,
        actor,
      }));
      await expectEvent('updated', () => setCommentResolved({
        documentId,
        threadId: thread.id,
        resolved: false,
        actor,
      }));
      await expectEvent('deleted', () => deleteCommentThread({
        documentId,
        threadId: thread.id,
        actor,
      }));
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('omits annotation ids when creating text and image thread events', async () => {
    const notify = spyOnNotify();
    const documentId = await createDocument();
    try {
      await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Text quote',
        body: 'Text comment',
        author: actor,
      });
      await createCommentThread(documentId, {
        id: randomUUID(),
        quote: '',
        body: 'Image comment',
        author: actor,
        assetId: randomUUID(),
        x: 0.25,
        y: 0.75,
      });

      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls[0]?.[0]).not.toHaveProperty('annotationId');
      expect(notify.mock.calls[1]?.[0]).not.toHaveProperty('annotationId');
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('publishes one updated event for a reply and bumps updated_at', async () => {
    const notify = spyOnNotify();
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      notify.mockClear();
      const withReply = await addCommentReply(documentId, thread.id, {
        id: randomUUID(),
        body: 'Agreed, cite it',
        author: actor,
      });
      expect(withReply?.replies).toHaveLength(1);
      expect(notify).toHaveBeenCalledTimes(1);
      const [event, client] = notify.mock.calls[0]!;
      expect(event).toEqual({
        documentId,
        threadId: thread.id,
        kind: 'updated',
        at: expect.any(String),
      });
      expect(Number.isNaN(Date.parse(event.at))).toBe(false);
      expect(client).toBe(pool);
      // timestamptz has microsecond precision, so a committed reply must
      // move the thread's updated_at past its creation timestamp.
      expect(withReply).not.toBeNull();
      expect(withReply!.updatedAt).not.toBe(thread.updatedAt);
      expect(withReply!.updatedAt > thread.updatedAt).toBe(true);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('publishes one updated event when a thread is resolved', async () => {
    const notify = spyOnNotify();
    const connect = vi.spyOn(pool, 'connect');
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      notify.mockClear();
      const resolved = await setCommentResolved({
        documentId,
        threadId: thread.id,
        resolved: true,
        actor,
      });
      expect(resolved?.resolved).toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      const [event, client] = notify.mock.calls[0]!;
      expect(event).toEqual({
        documentId,
        threadId: thread.id,
        kind: 'updated',
        at: expect.any(String),
      });
      // Resolving checks out a transaction client: not the pool itself,
      // and the very client pool.connect handed the mutation. pg's own
      // pool.query path also calls connect(callback), so the mutation's
      // checkout is the only zero-argument call.
      expect(client).not.toBe(pool);
      const checkoutIndex = connect.mock.calls.findIndex(
        (call) => (call as unknown[]).length === 0,
      );
      expect(checkoutIndex).toBeGreaterThanOrEqual(0);
      expect(client).toBe(await connect.mock.results[checkoutIndex]!.value);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('publishes one deleted event when a thread is deleted', async () => {
    const notify = spyOnNotify();
    const connect = vi.spyOn(pool, 'connect');
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      notify.mockClear();
      await expect(
        deleteCommentThread({documentId, threadId: thread.id, actor}),
      ).resolves.toBe(true);
      expect(notify).toHaveBeenCalledTimes(1);
      const [event, client] = notify.mock.calls[0]!;
      expect(event).toEqual({
        documentId,
        threadId: thread.id,
        kind: 'deleted',
        at: expect.any(String),
      });
      // Deleting checks out a transaction client: not the pool itself,
      // and the very client pool.connect handed the mutation (the only
      // zero-argument connect call; pool.query passes a callback).
      expect(client).not.toBe(pool);
      const checkoutIndex = connect.mock.calls.findIndex(
        (call) => (call as unknown[]).length === 0,
      );
      expect(checkoutIndex).toBeGreaterThanOrEqual(0);
      expect(client).toBe(await connect.mock.results[checkoutIndex]!.value);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('publishes nothing for mutations that change no rows', async () => {
    const notify = spyOnNotify();
    const documentId = await createDocument();
    try {
      await expect(
        addCommentReply(documentId, 'missing', {
          id: randomUUID(),
          body: 'Reply to nothing',
          author: actor,
        }),
      ).resolves.toBeNull();
      await expect(
        setCommentResolved({documentId, threadId: 'missing', resolved: true, actor}),
      ).resolves.toBeNull();
      await expect(
        deleteCommentThread({documentId, threadId: 'missing', actor}),
      ).resolves.toBe(false);
      expect(notify).not.toHaveBeenCalled();
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('publishes nothing when the payload is rejected before the insert', async () => {
    const notify = spyOnNotify();
    const documentId = await createDocument();
    try {
      await expect(
        createCommentThread(documentId, {
          id: randomUUID(),
          quote: 'Needs a citation',
          body: 'x'.repeat(5001),
          author: actor,
        }),
      ).rejects.toMatchObject({status: 413});
      expect(notify).not.toHaveBeenCalled();
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  // A publish failure happens after the mutation is durable, so it must
  // never fail the caller: count it and stay quiet — the lifecycle-event
  // doctrine. Each test rejects only the publish of the mutation under
  // test; the setup create's publish resolves.
  it('keeps a committed create when the publish fails, and counts the failure', async () => {
    const notify = spyOnNotify();
    notify.mockRejectedValue(new Error('notify refused'));
    const documentId = await createDocument();
    try {
      const id = randomUUID();
      const thread = await createCommentThread(documentId, {
        id,
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      expect(thread).toMatchObject({documentId, id});
      expect(notify).toHaveBeenCalledTimes(1);
      expect(await publishFailures()).toBe(1);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('keeps a committed reply when the publish fails, and counts the failure', async () => {
    const notify = spyOnNotify();
    notify
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('notify refused'));
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      const withReply = await addCommentReply(documentId, thread.id, {
        id: randomUUID(),
        body: 'Agreed, cite it',
        author: actor,
      });
      expect(withReply?.replies).toHaveLength(1);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(await publishFailures()).toBe(1);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('keeps a committed resolve when the publish fails, and counts the failure', async () => {
    const notify = spyOnNotify();
    notify
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('notify refused'));
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      const resolved = await setCommentResolved({
        documentId,
        threadId: thread.id,
        resolved: true,
        actor,
      });
      expect(resolved?.resolved).toBe(true);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(await publishFailures()).toBe(1);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });

  it('returns true for a committed delete when the publish fails, and counts the failure', async () => {
    const notify = spyOnNotify();
    notify
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('notify refused'));
    const documentId = await createDocument();
    try {
      const thread = await createCommentThread(documentId, {
        id: randomUUID(),
        quote: 'Needs a citation',
        body: 'Please cite this',
        author: actor,
      });
      await expect(
        deleteCommentThread({documentId, threadId: thread.id, actor}),
      ).resolves.toBe(true);
      await expect(getCommentThread(documentId, thread.id)).resolves.toBeNull();
      expect(notify).toHaveBeenCalledTimes(2);
      expect(await publishFailures()).toBe(1);
    } finally {
      await pool.query('DELETE FROM documents WHERE id = $1', [documentId]);
    }
  });
});

