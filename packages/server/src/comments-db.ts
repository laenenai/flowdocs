import {pool} from './db.js';
import type {
  CommentAuthor,
  CommentReply,
  CommentThread,
  CreateCommentReplyInput,
  CreateCommentThreadInput,
} from './comments-types.js';

type CommentReplyJson = {
  id: string;
  threadId: string;
  body: string;
  author: CommentAuthor;
  createdAt: string;
};

type CommentThreadRow = {
  id: string;
  document_id: string;
  quote: string;
  body: string;
  author_id: string;
  author_name: string;
  author_color: string | null;
  resolved: boolean;
  created_at: Date;
  updated_at: Date;
  replies: CommentReplyJson[];
};

const THREAD_SELECT = `
  SELECT
    t.id,
    t.document_id,
    t.quote,
    t.body,
    t.author_id,
    t.author_name,
    t.author_color,
    t.resolved,
    t.created_at,
    t.updated_at,
    COALESCE(
      json_agg(
        json_build_object(
          'id', r.id,
          'threadId', r.thread_id,
          'body', r.body,
          'author', json_build_object(
            'id', r.author_id,
            'name', r.author_name,
            'color', r.author_color
          ),
          'createdAt', r.created_at
        )
        ORDER BY r.created_at ASC
      ) FILTER (WHERE r.id IS NOT NULL),
      '[]'::json
    ) AS replies
  FROM comment_threads t
  LEFT JOIN comment_replies r ON r.thread_id = t.id
`;

function authorOf(
  id: string,
  name: string,
  color: string | null,
): CommentAuthor {
  return color === null ? {id, name} : {id, name, color};
}

function toThread(row: CommentThreadRow): CommentThread {
  const replies: CommentReply[] = (row.replies ?? []).map((reply) => ({
    id: reply.id,
    threadId: reply.threadId,
    body: reply.body,
    author: reply.author.color
      ? reply.author
      : {id: reply.author.id, name: reply.author.name},
    createdAt: new Date(reply.createdAt).toISOString(),
  }));

  return {
    id: row.id,
    documentId: row.document_id,
    quote: row.quote,
    body: row.body,
    author: authorOf(row.author_id, row.author_name, row.author_color),
    resolved: row.resolved,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    replies,
  };
}

export async function listCommentThreads(
  documentId: string,
): Promise<CommentThread[]> {
  const result = await pool.query<CommentThreadRow>(
    `${THREAD_SELECT}
     WHERE t.document_id = $1
     GROUP BY t.id
     ORDER BY t.created_at ASC`,
    [documentId],
  );
  return result.rows.map(toThread);
}

export async function getCommentThread(
  documentId: string,
  threadId: string,
): Promise<CommentThread | null> {
  const result = await pool.query<CommentThreadRow>(
    `${THREAD_SELECT}
     WHERE t.document_id = $1 AND t.id = $2
     GROUP BY t.id`,
    [documentId, threadId],
  );
  return result.rows[0] ? toThread(result.rows[0]) : null;
}

export async function createCommentThread(
  documentId: string,
  input: CreateCommentThreadInput,
): Promise<CommentThread> {
  await pool.query(
    `INSERT INTO comment_threads
       (id, document_id, quote, body, author_id, author_name, author_color)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.id,
      documentId,
      input.quote,
      input.body,
      input.author.id,
      input.author.name,
      input.author.color ?? null,
    ],
  );
  const thread = await getCommentThread(documentId, input.id);
  if (!thread) {
    throw new Error('Comment thread was not created');
  }
  return thread;
}

export async function addCommentReply(
  documentId: string,
  threadId: string,
  input: CreateCommentReplyInput,
): Promise<CommentThread | null> {
  const exists = await getCommentThread(documentId, threadId);
  if (!exists) {
    return null;
  }
  await pool.query(
    `INSERT INTO comment_replies
       (id, thread_id, body, author_id, author_name, author_color)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      input.id,
      threadId,
      input.body,
      input.author.id,
      input.author.name,
      input.author.color ?? null,
    ],
  );
  return getCommentThread(documentId, threadId);
}

export async function setCommentResolved(
  documentId: string,
  threadId: string,
  resolved: boolean,
): Promise<CommentThread | null> {
  const result = await pool.query(
    `UPDATE comment_threads
        SET resolved = $3, updated_at = now()
      WHERE document_id = $1 AND id = $2`,
    [documentId, threadId, resolved],
  );
  if (result.rowCount !== 1) {
    return null;
  }
  return getCommentThread(documentId, threadId);
}

export async function deleteCommentThread(
  documentId: string,
  threadId: string,
): Promise<boolean> {
  const result = await pool.query(
    'DELETE FROM comment_threads WHERE document_id = $1 AND id = $2',
    [documentId, threadId],
  );
  return result.rowCount === 1;
}
