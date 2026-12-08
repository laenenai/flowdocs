import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

import {listCommentReplyPage,listCommentThreadPage,listCommentThreads} from './comments-db.js';
import {pool} from './db-pool.js';

const documentId = randomUUID();
const threadIds = Array.from({length: 51},() => randomUUID());

describe.skipIf(!TEST_DATABASE_URL)('comment cursor pagination with real PostgreSQL rows',() => {
  beforeAll(async () => {
    await pool.query("INSERT INTO documents(id,bucket,key,title) VALUES($1,'default',$2,'Pagination')",[documentId,`task11/${documentId}`]);
    for (const [index,id] of threadIds.entries()) {
      await pool.query(`INSERT INTO comment_threads(id,document_id,quote,body,author_id,author_name,created_at,updated_at)
        VALUES($1,$2,'quote',$3,'author','Author',$4,$4)`,[id,documentId,`Thread ${index}`,new Date(1_700_000_000_000+index*1000)]);
    }
    for (let index = 0; index < 101; index += 1) {
      await pool.query(`INSERT INTO comment_replies(id,thread_id,body,author_id,author_name,created_at)
        VALUES($1,$2,$3,'author','Author',$4)`,[randomUUID(),threadIds[0],`Reply ${index}`,new Date(1_700_000_000_000+index*1000)]);
    }
  });

  afterAll(async () => {
    await pool.query('DELETE FROM tree_artifact_copies WHERE target_document_id=$1',[documentId]).catch(() => undefined);
    await pool.query('DELETE FROM comment_replies WHERE thread_id=ANY($1)',[threadIds]).catch(() => undefined);
    await pool.query('DELETE FROM comment_threads WHERE document_id=$1',[documentId]).catch(() => undefined);
    await pool.query('DELETE FROM documents WHERE id=$1',[documentId]).catch(() => undefined);
    await pool.end();
  });

  it('returns every thread and reply through independent bounded cursors',async () => {
    const first = await listCommentThreadPage(documentId);
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBe(50);
    expect(first.items[0]?.replies).toHaveLength(100);
    expect(first.items[0]?.nextReplyCursor).toBe(100);
    const second = await listCommentThreadPage(documentId,first.nextCursor!);
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect([...first.items,...second.items].map((thread) => thread.id)).toEqual(threadIds);

    const replies = await listCommentReplyPage(documentId,threadIds[0]!,first.items[0]!.nextReplyCursor!);
    expect(replies.items).toHaveLength(1);
    expect(replies.nextCursor).toBeNull();
    const all = await listCommentThreads(documentId);
    expect(all).toHaveLength(51);
    expect(all[0]?.replies).toHaveLength(101);
  },20_000);
});
