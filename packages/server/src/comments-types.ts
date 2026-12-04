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
 * A thread is either a legacy text/mark thread or an image pin. Image
 * coordinates are normalized to the displayed image (0..1).
 */
export type CommentAnchor =
  | {kind: 'text'}
  | {kind: 'image'; assetId: string; x: number; y: number};

export type CommentThread = {
  id: string;
  documentId: string;
  quote: string;
  body: string;
  author: CommentAuthor;
  anchor: CommentAnchor;
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
  replies: CommentReply[];
};

export type CreateCommentThreadInput = {
  id: string;
  /** Empty for image threads. */
  quote: string;
  body: string;
  author: CommentAuthor;
  /** Present for image threads; x/y must both be supplied with it. */
  assetId?: string;
  x?: number;
  y?: number;
};

export type CreateCommentReplyInput = {
  id: string;
  body: string;
  author: CommentAuthor;
};
