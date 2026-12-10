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
 * A thread is a legacy text/mark thread, an image pin, or a PDF annotation.
 * Image coordinates are normalized to the displayed image (0..1); PDF pages
 * are zero-based.
 */
export type CommentAnchor =
  | {kind: 'text'}
  | {kind: 'image'; assetId: string; x: number; y: number}
  | {kind: 'pdf'; assetId: string; annotationId: string; page: number};

export type CommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: CommentAuthor;
  anchor: CommentAnchor;
  /** The template block this thread is about, when the caller supplied one. */
  blockId: string | null;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
};

export type CreateCommentThreadInput = {
  id: string;
  /** Empty for image and PDF threads. */
  quote: string;
  body: string;
  author: CommentAuthor;
  /** Present for image threads with x/y, or PDF threads with annotationId/page. */
  assetId?: string;
  x?: number;
  y?: number;
  annotationId?: string;
  /** Zero-based PDF page index. */
  page?: number;
  /** Optional association with a live template block. */
  blockId?: string;
};

export type SetCommentResolvedInput = {
  documentId: string;
  threadId: string;
  resolved: boolean;
  actor: CommentAuthor;
};

export type DeleteCommentThreadInput = {
  documentId: string;
  threadId: string;
  actor: CommentAuthor;
};

export type CreateCommentReplyInput = {
  id: string;
  body: string;
  author: CommentAuthor;
};
