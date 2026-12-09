/**
 * Identifier-only comment change events.
 *
 * Comments are Postgres facts served by the comments API, so their change
 * signal travels over Postgres `NOTIFY` on a dedicated channel: every
 * committed mutation publishes one event, and later tasks fan the channel
 * out to browsers over an authenticated SSE stream. The payload carries
 * identifiers and a timestamp only — never comment bodies, authors, or
 * geometry, because the stream replays this JSON verbatim to every
 * viewer that can read the document. Bodies stay behind the comments API.
 *
 * The publish itself is one parameterized statement, `pg_notify($1, $2)`,
 * so no caller-controlled value is ever interpolated into the SQL text.
 */

import {pool} from './db-pool.js';

/** Fixed channel name; payloads are identifier-only `CommentEvent` JSON. */
export const COMMENT_EVENT_CHANNEL = 'flowdoc_comments';

export type CommentEventKind = 'created' | 'updated' | 'deleted';

export type CommentEvent = {
  documentId: string;
  threadId: string;
  kind: CommentEventKind;
  /** ISO timestamp of the change the event describes. */
  at: string;
  /** Reserved for the annotation viewer; never a comment body. */
  annotationId?: string;
};

/**
 * Anything that can run the notify: the shared pool, or the checked-out
 * client the mutation itself used.
 */
export type CommentEventClient = {
  query: (text: string, values?: unknown[]) => Promise<unknown>;
};

/**
 * Publish one comment change event. Mutations must call this only after
 * their change is durable (a committed statement or transaction): a
 * listener refetches on the event, so it must never be told about a
 * change that rolled back.
 */
export async function notifyCommentChanged(
  event: CommentEvent,
  client?: CommentEventClient,
): Promise<void> {
  await (client ?? pool).query('SELECT pg_notify($1, $2)', [
    COMMENT_EVENT_CHANNEL,
    JSON.stringify(event),
  ]);
}
