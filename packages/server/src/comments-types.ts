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

export type CreateCommentThreadInput = {
  id: string;
  quote: string;
  body: string;
  author: CommentAuthor;
};

export type CreateCommentReplyInput = {
  id: string;
  body: string;
  author: CommentAuthor;
};
