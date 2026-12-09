import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';

import {afterAll, describe, expect, it} from 'vitest';

import {pool} from './db.js';
import {
  createCommentThread,
  deleteCommentThread,
  getCommentThread,
  setCommentResolved,
} from './comments-db.js';

const actor = {color: '#2563eb', id: 'commenter-1', name: 'Ada'};

async function createDocument(): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'Comments')`,
    [id, `comments-test/${id}`],
  );
  return id;
}

describe.skipIf(!TEST_DATABASE_URL)('comments without blocking', () => {
  afterAll(async () => {
    await pool.end();
  });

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
