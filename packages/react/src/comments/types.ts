export type CommentAuthor = {
  id: string;
  name: string;
  color?: string;
};

export type CommentReply = {
  id: string;
  threadId: string;
  body: string;
  author: CommentAuthor;
  createdAt: string;
};

export type CommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: CommentAuthor;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
};

export type CreateCommentInput = {
  /** The mark id stored in the Lexical document. */
  id: string;
  quote: string;
  body: string;
  author: CommentAuthor;
};

export type CreateReplyInput = {
  body: string;
  author: CommentAuthor;
};

/**
 * Implement this against any backend. The editor stores only the mark id in
 * the document; the body, author, replies, and resolved state live wherever
 * `list` / `create` / `reply` / `setResolved` / `remove` read and write them.
 */
export type CommentsAdapter = {
  list(documentId: string, signal?: AbortSignal): Promise<CommentThread[]>;
  create(
    documentId: string,
    input: CreateCommentInput,
  ): Promise<CommentThread>;
  reply(
    documentId: string,
    threadId: string,
    input: CreateReplyInput,
  ): Promise<CommentThread>;
  setResolved(
    documentId: string,
    threadId: string,
    resolved: boolean,
  ): Promise<CommentThread>;
  remove(documentId: string, threadId: string): Promise<void>;
};

export type CommentsConfig = {
  adapter: CommentsAdapter;
  author: CommentAuthor;
  /**
   * Re-fetch threads on an interval. Defaults to 0 (no polling); mutations
   * always refresh the affected thread immediately.
   */
  pollIntervalMs?: number;
};
