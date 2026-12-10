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

/**
 * Where a thread is anchored. Text threads use the mark id stored in the
 * Lexical document; image threads point at a normalized position on an image;
 * PDF threads point at an annotation on a zero-based page.
 */
export type ImageCommentAnchor = {
  kind: 'image';
  assetId: string;
  /** Normalized horizontal position in `[0,1]`. */
  x: number;
  /** Normalized vertical position in `[0,1]`. */
  y: number;
};

export type PdfCommentAnchor = {
  kind: 'pdf';
  assetId: string;
  annotationId: string;
  /** Zero-based PDF page index. */
  page: number;
};

export type CommentAnchor = {kind: 'text'} | ImageCommentAnchor | PdfCommentAnchor;

export type CommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: CommentAuthor;
  anchor: CommentAnchor;
  blockId?: string | null;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
};

/** A thread narrowed to an image anchor. */
export type ImageCommentThread = CommentThread & {anchor: ImageCommentAnchor};

/** True when the thread is a pin on an image rather than a text mark. */
export function isImageThread(thread: CommentThread): thread is ImageCommentThread {
  return thread.anchor?.kind === 'image';
}

export type CreateCommentInput = {
  /** The mark id stored in the Lexical document. */
  id: string;
  /** Empty for image and PDF threads. */
  quote: string;
  body: string;
  author: CommentAuthor;
  /** Present for image threads with x/y, or PDF threads with annotationId/page. */
  assetId?: string;
  /** Normalized horizontal position in `[0,1]`. */
  x?: number;
  /** Normalized vertical position in `[0,1]`. */
  y?: number;
  annotationId?: string;
  /** Zero-based PDF page index. */
  page?: number;
  /** Optional live block association, validated by the server. */
  blockId?: string;
};

export type CreateReplyInput = {
  body: string;
  author: CommentAuthor;
};

export type CommentEventKind = 'created' | 'updated' | 'deleted';

/**
 * Identifier-only change signal carried on the comments SSE stream
 * (`event: comments`). Never carries comment bodies or authors; listeners
 * refetch the affected thread through the comments API.
 */
export type CommentEvent = {
  documentId: string;
  threadId: string;
  kind: CommentEventKind;
  at: string;
  annotationId?: string;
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
  /**
   * Optional live delivery of change events. Returns an unsubscribe function
   * that aborts the stream. Adapters without live events leave this undefined
   * and callers fall back to polling.
   */
  subscribe?: (
    documentId: string,
    listener: (event: CommentEvent) => void,
    signal?: AbortSignal,
  ) => () => void;
};

export type CommentsConfig = {
  adapter: CommentsAdapter;
  author: CommentAuthor;
  /**
   * Whether this user may add comments and image annotations. Defaults to
   * `true`; set it to `false` for viewers so pins still render but no annotate
   * action is offered.
   */
  canComment?: boolean;
  /**
   * Re-fetch threads on an interval. Defaults to 0 (no polling); mutations
   * always refresh the affected thread immediately.
   */
  pollIntervalMs?: number;
};
