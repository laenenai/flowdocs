import type {AccessClaims} from './auth-types.js';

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
  /** The template block this thread is about, when the caller supplied one. */
  blockId: string | null;
  /** A reviewer assertion that this thread blocks submission/acceptance. */
  blocking: boolean;
  /** Whoever last set or cleared `blocking`. */
  blockingMarkedBy: string | null;
  blockingMarkedAt: string | null;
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
  /** Optional association with a live template block. */
  blockId?: string;
};

export type SetCommentBlockingInput = {
  documentId: string;
  threadId: string;
  blocking: boolean;
  actor: CommentAuthor;
  reason?: string;
  /** Verified claims, when available, for the reopen audit context. */
  claims?: AccessClaims;
};

export type SetCommentResolvedInput = {
  documentId: string;
  threadId: string;
  resolved: boolean;
  actor: CommentAuthor;
  /**
   * Explicit server-side authorization: resolving a currently blocking thread
   * clears a reviewer assertion, so callers must hold `review`. A direct
   * service caller cannot bypass this by omitting the route check.
   */
  canClearBlocking: boolean;
};

export type DeleteCommentThreadInput = {
  documentId: string;
  threadId: string;
  actor: CommentAuthor;
  /**
   * Explicit server-side authorization: deleting an unresolved blocking thread
   * removes a reviewer assertion, so callers must hold `review`.
   */
  canDeleteBlocking: boolean;
};

export type CreateCommentReplyInput = {
  id: string;
  body: string;
  author: CommentAuthor;
};
