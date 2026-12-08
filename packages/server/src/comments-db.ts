import {randomUUID} from 'node:crypto';

import type {PoolClient} from 'pg';

import {pool} from './db.js';
import type {
  CommentAnchor,
  CommentAuthor,
  CommentReply,
  CommentThread,
  CreateCommentReplyInput,
  CreateCommentThreadInput,
  DeleteCommentThreadInput,
  SetCommentBlockingInput,
  SetCommentResolvedInput,
} from './comments-types.js';
import type {FlowdocCommentThread} from './flowdoc/types.js';
import {recordBlockingCommentReopen} from './templates/reviews.js';
import {HttpError} from './types.js';
import {assertCommentBudget,createPage,INPUT_BUDGETS,runWithinWorkBudget} from './input-budgets.js';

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
  anchor_kind: string | null;
  asset_id: string | null;
  asset_x: number | null;
  asset_y: number | null;
  resolved: boolean;
  block_id: string | null;
  blocking: boolean;
  blocking_marked_by: string | null;
  blocking_marked_at: Date | null;
  created_at: Date;
  updated_at: Date;
  replies: CommentReplyJson[];
};

function threadSelect(replyLimit?: number): string {
  return `
    SELECT
      t.id,
      t.document_id,
      t.quote,
      t.body,
      t.author_id,
      t.author_name,
      t.author_color,
      t.anchor_kind,
      t.asset_id,
      t.asset_x,
      t.asset_y,
      t.resolved,
      t.block_id,
      t.blocking,
      t.blocking_marked_by,
      t.blocking_marked_at,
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
          ORDER BY r.created_at ASC,r.id ASC
        ) FILTER (WHERE r.id IS NOT NULL),
        '[]'::json
      ) AS replies
    FROM comment_threads t
    LEFT JOIN LATERAL (
      SELECT * FROM comment_replies WHERE thread_id = t.id
      ORDER BY created_at ASC,id ASC${replyLimit === undefined ? '' : ` LIMIT ${replyLimit}`}
    ) r ON true
  `;
}

const THREAD_SELECT = threadSelect();
const THREAD_PAGE_SELECT = threadSelect(101);

function authorOf(
  id: string,
  name: string,
  color: string | null,
): CommentAuthor {
  return color === null ? {id, name} : {id, name, color};
}

function anchorOf(row: CommentThreadRow): CommentAnchor {
  if (
    row.anchor_kind === 'image' &&
    row.asset_id !== null &&
    row.asset_x !== null &&
    row.asset_y !== null
  ) {
    return {
      kind: 'image',
      assetId: row.asset_id,
      x: Number(row.asset_x),
      y: Number(row.asset_y),
    };
  }
  // Columns predate image anchors (or an asset was hard-deleted): keep the
  // thread readable as a legacy text thread.
  return {kind: 'text'};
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
    anchor: anchorOf(row),
    blockId: row.block_id ?? null,
    blocking: row.blocking ?? false,
    blockingMarkedBy: row.blocking_marked_by ?? null,
    blockingMarkedAt:
      row.blocking_marked_at === null || row.blocking_marked_at === undefined
        ? null
        : new Date(row.blocking_marked_at).toISOString(),
    resolved: row.resolved,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    replies,
  };
}

export type CommentCursorPage<T> = {items: T[]; nextCursor: number | null};
export type CommentThreadPageItem = CommentThread & {nextReplyCursor: number | null};
type CommentReplyRow = {
  id: string;
  thread_id: string;
  body: string;
  author_id: string;
  author_name: string;
  author_color: string | null;
  created_at: Date;
};

function replyOf(row: CommentReplyRow): CommentReply {
  return {
    id: row.id,
    threadId: row.thread_id,
    body: row.body,
    author: authorOf(row.author_id,row.author_name,row.author_color),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Work cancelled');
}

/**
 * Execute one bounded read with a server-side timeout and real backend cancel.
 * Pool-owned clients use a read-only transaction; injected clients restore the
 * previous session timeout in every exit path.
 */
export async function runCommentQueryWithBudget<T>(
  options: {client?: PoolClient; signal: AbortSignal; budgetMs?: number},
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const owned = options.client === undefined;
  const client = options.client ?? await pool.connect();
  const budget = Math.min(INPUT_BUDGETS.workMs,Math.max(1,options.budgetMs ?? INPUT_BUDGETS.workMs));
  const deadline = Date.now()+budget;
  const signal = options.signal;
  const backendPid = (client as PoolClient & {processID?: number}).processID;
  let restoreTimeout: string | undefined;
  let cancelRequested = false;
  const cancel = () => {
    if (cancelRequested) return;
    cancelRequested = true;
    if (backendPid !== undefined) {
      void pool.query('SELECT pg_cancel_backend($1)',[backendPid]).catch(() => undefined);
    }
  };
  signal.addEventListener('abort',cancel,{once: true});
  try {
    throwIfAborted(signal);
    const remaining = Math.max(1,deadline-Date.now());
    if (owned) {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${remaining}`);
    } else {
      const previous = await client.query<{statement_timeout: string}>('SHOW statement_timeout');
      restoreTimeout = previous.rows[0]?.statement_timeout ?? '0';
      await client.query(`SET statement_timeout = ${remaining}`);
    }
    throwIfAborted(signal);
    return await work(client);
  } finally {
    signal.removeEventListener('abort',cancel);
    if (owned) {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    } else if (restoreTimeout !== undefined) {
      await client.query('SELECT set_config(\'statement_timeout\',$1,false)',[restoreTimeout]).catch(() => undefined);
    }
  }
}

/** One 50-thread page; each thread also exposes its independent 100-reply cursor. */
export async function listCommentThreadPage(
  documentId: string,
  cursor = 0,
  options: {client?: PoolClient; signal?: AbortSignal; budgetMs?: number} = {},
): Promise<CommentCursorPage<CommentThreadPageItem>> {
  createPage([],cursor,50);
  return runWithinWorkBudget(async (signal) => {
    throwIfAborted(signal);
    const result = await runCommentQueryWithBudget({...options,signal},(client) => client.query<CommentThreadRow>(
      `${THREAD_PAGE_SELECT}
       WHERE t.document_id = $1
       GROUP BY t.id
       ORDER BY t.created_at ASC,t.id ASC
       OFFSET $2
       LIMIT 51`,
      [documentId,cursor],
    ));
    throwIfAborted(signal);
    const rows = createPage(result.rows,0,50);
    const items = rows.items.map((row) => {
      const replies = createPage(row.replies ?? [],0,100);
      return {...toThread({...row,replies: replies.items}),nextReplyCursor: replies.nextCursor};
    });
    // Validate the complete projected page, including all retained replies.
    createPage(items,0,50);
    return {items,nextCursor: rows.nextCursor === null ? null : cursor+rows.nextCursor};
  },{signal: options.signal,budgetMs: options.budgetMs});
}

export async function listCommentReplyPage(
  documentId: string,
  threadId: string,
  cursor = 0,
  options: {client?: PoolClient; signal?: AbortSignal; budgetMs?: number} = {},
): Promise<CommentCursorPage<CommentReply>> {
  createPage([],cursor,100);
  return runWithinWorkBudget(async (signal) => {
    throwIfAborted(signal);
    const result = await runCommentQueryWithBudget({...options,signal},(client) => client.query<CommentReplyRow>(
      `SELECT r.id,r.thread_id,r.body,r.author_id,r.author_name,r.author_color,r.created_at
         FROM comment_replies r
         JOIN comment_threads t ON t.id=r.thread_id AND t.document_id=$1
        WHERE r.thread_id=$2
        ORDER BY r.created_at ASC,r.id ASC
        OFFSET $3
        LIMIT 101`,
      [documentId,threadId,cursor],
    ));
    throwIfAborted(signal);
    const page = createPage(result.rows.map(replyOf),0,100);
    return {items: page.items,nextCursor: page.nextCursor === null ? null : cursor+page.nextCursor};
  },{signal: options.signal,budgetMs: options.budgetMs});
}

export async function listCommentThreads(
  documentId: string,
  client?: PoolClient,
): Promise<CommentThread[]> {
  const result = await (client ?? pool).query<CommentThreadRow>(
    `${THREAD_SELECT}
     WHERE t.document_id = $1
     GROUP BY t.id
     ORDER BY t.created_at ASC,t.id ASC`,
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
  try { assertCommentBudget({body: input.body,quote: input.quote}); }
  catch { throw new HttpError(413,'Comment payload exceeds its budget','CommentPayloadTooLarge'); }
  const isImage = input.assetId !== undefined;
  if (isImage && (input.x === undefined || input.y === undefined)) {
    throw new Error('Image anchor requires both x and y coordinates');
  }
  await pool.query(
    `INSERT INTO comment_threads
       (id, document_id, quote, body, author_id, author_name, author_color,
        anchor_kind, asset_id, asset_x, asset_y, block_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      input.id,
      documentId,
      input.quote,
      input.body,
      input.author.id,
      input.author.name,
      input.author.color ?? null,
      isImage ? 'image' : 'text',
      isImage ? input.assetId : null,
      isImage ? input.x : null,
      isImage ? input.y : null,
      input.blockId ?? null,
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
  try { assertCommentBudget({body: input.body}); }
  catch { throw new HttpError(413,'Comment payload exceeds its budget','CommentPayloadTooLarge'); }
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

/**
 * A reviewer resolving a blocking thread clears the blocker and records the
 * clear in the append-only history. Resolving one requires `review` because it
 * clears a reviewer assertion. Un-resolving only reopens the normal comment
 * thread: it never restores `blocking`, so an open blocker can only be created
 * through the review-only blocking route. Both paths take the document row lock
 * first.
 */
export async function setCommentResolved({
  documentId,
  threadId,
  resolved,
  actor,
  canClearBlocking,
}: SetCommentResolvedInput): Promise<CommentThread | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
      [documentId],
    );
    const existing = await client.query<{blocking: boolean}>(
      `SELECT blocking
         FROM comment_threads
        WHERE document_id = $1 AND id = $2
        FOR UPDATE`,
      [documentId, threadId],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      await client.query('ROLLBACK');
      return null;
    }

    if (resolved && row.blocking && !canClearBlocking) {
      throw new HttpError(
        403,
        'Resolving a blocking comment requires review access',
      );
    }

    if (resolved && row.blocking) {
      await client.query(
        `UPDATE comment_threads
            SET resolved = true,
                blocking = false,
                blocking_marked_by = $3,
                blocking_marked_at = now(),
                updated_at = now()
          WHERE document_id = $1 AND id = $2`,
        [documentId, threadId, actor.id],
      );
      await client.query(
        `INSERT INTO comment_blocking_events
           (id, document_id, thread_id, blocking, actor_id, actor_name, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          randomUUID(),
          documentId,
          threadId,
          false,
          actor.id,
          actor.name,
          'resolved',
        ],
      );
    } else {
      await client.query(
        `UPDATE comment_threads
            SET resolved = $3, updated_at = now()
          WHERE document_id = $1 AND id = $2`,
        [documentId, threadId, resolved],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return getCommentThread(documentId, threadId);
}

function normalizedEventReason(reason: string | undefined): string | null {
  if (reason === undefined) {
    return null;
  }
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Set or clear a thread's blocking assertion. Every action appends a row to
 * `comment_blocking_events`; the columns on `comment_threads` are only the
 * latest-value cache. Marking a thread blocking after acceptance appends a
 * sticky `reopen` event in the same transaction; clearing or resolving the
 * thread never undoes it.
 */
export async function setCommentBlocking({
  documentId,
  threadId,
  blocking,
  actor,
  reason,
  claims,
}: SetCommentBlockingInput): Promise<CommentThread | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialize with accept and with concurrent blocking marks: the document
    // row is the lock both paths take before reading comments/status events.
    await client.query(
      'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
      [documentId],
    );
    const existing = await client.query<{resolved: boolean}>(
      `SELECT resolved
         FROM comment_threads
        WHERE document_id = $1 AND id = $2
        FOR UPDATE`,
      [documentId, threadId],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      await client.query('ROLLBACK');
      return null;
    }
    if (blocking && row.resolved) {
      throw new HttpError(
        409,
        'A resolved thread cannot be marked blocking; un-resolve it first',
        'ThreadResolved',
      );
    }
    const result = await client.query(
      `UPDATE comment_threads
          SET blocking = $3,
              blocking_marked_by = $4,
              blocking_marked_at = now(),
              updated_at = now()
        WHERE document_id = $1 AND id = $2`,
      [documentId, threadId, blocking, actor.id],
    );
    if (result.rowCount !== 1) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query(
      `INSERT INTO comment_blocking_events
         (id, document_id, thread_id, blocking, actor_id, actor_name, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(),
        documentId,
        threadId,
        blocking,
        actor.id,
        actor.name,
        normalizedEventReason(reason),
      ],
    );
    if (blocking) {
      await recordBlockingCommentReopen(client, {
        documentId,
        threadId,
        actor,
        reason,
        claims,
      });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  return getCommentThread(documentId, threadId);
}

/**
 * Deleting an unresolved blocking thread removes a reviewer blocker, so it
 * requires `review`. The clear is appended to the audit table before the
 * thread row disappears; the event table has no thread FK, so the history
 * survives. Non-blocking threads can still be deleted by any commenter.
 */
export async function deleteCommentThread({
  documentId,
  threadId,
  actor,
  canDeleteBlocking,
}: DeleteCommentThreadInput): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'SELECT id FROM documents WHERE id = $1 FOR UPDATE',
      [documentId],
    );
    const existing = await client.query<{
      blocking: boolean;
      resolved: boolean;
    }>(
      `SELECT blocking, resolved
         FROM comment_threads
        WHERE document_id = $1 AND id = $2
        FOR UPDATE`,
      [documentId, threadId],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      await client.query('ROLLBACK');
      return false;
    }
    const openBlocker = row.blocking && !row.resolved;
    if (openBlocker && !canDeleteBlocking) {
      throw new HttpError(
        403,
        'Deleting a blocking comment requires review access',
      );
    }
    if (openBlocker) {
      await client.query(
        `INSERT INTO comment_blocking_events
           (id, document_id, thread_id, blocking, actor_id, actor_name, reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          randomUUID(),
          documentId,
          threadId,
          false,
          actor.id,
          actor.name,
          'thread deleted',
        ],
      );
    }
    await client.query(
      'DELETE FROM comment_threads WHERE document_id = $1 AND id = $2',
      [documentId, threadId],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Persist an imported FlowDoc comment set in one transaction. The threads
 * come from a validated archive and carry their original timestamps,
 * resolved state, and anchors, so `createCommentThread` — which stamps
 * `now()` and defaults `resolved` — cannot be used. Every statement is
 * parameterized; a duplicate id or any bad row rolls back the whole set.
 * Threads and replies are inserted in array order.
 */
export async function insertImportedCommentThreads(
  documentId: string,
  threads: FlowdocCommentThread[],
): Promise<void> {
  try {
    for (const thread of threads) {
      assertCommentBudget({body: thread.body,quote: thread.quote});
      for (const reply of thread.replies) assertCommentBudget({body: reply.body});
    }
  } catch { throw new HttpError(413,'Comment payload exceeds its budget','CommentPayloadTooLarge'); }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const thread of threads) {
      const anchor = thread.anchor;
      const isImage = anchor.kind === 'image';
      await client.query(
        `INSERT INTO comment_threads
           (id, document_id, quote, body, author_id, author_name, author_color,
            anchor_kind, asset_id, asset_x, asset_y, resolved,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          thread.id,
          documentId,
          thread.quote,
          thread.body,
          thread.author.id,
          thread.author.name,
          thread.author.color ?? null,
          isImage ? 'image' : 'text',
          isImage ? anchor.assetId : null,
          isImage ? anchor.x : null,
          isImage ? anchor.y : null,
          thread.resolved,
          new Date(thread.createdAt),
          new Date(thread.updatedAt),
        ],
      );
    }
    for (const thread of threads) {
      for (const reply of thread.replies) {
        await client.query(
          `INSERT INTO comment_replies
             (id, thread_id, body, author_id, author_name, author_color,
              created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            reply.id,
            thread.id,
            reply.body,
            reply.author.id,
            reply.author.name,
            reply.author.color ?? null,
            new Date(reply.createdAt),
          ],
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
