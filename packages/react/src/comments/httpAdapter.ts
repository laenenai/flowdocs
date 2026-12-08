import type {
  CommentThread,
  CommentsAdapter,
  CreateCommentInput,
  CreateReplyInput,
} from './types';

type HttpCommentThread = CommentThread & {nextReplyCursor?: number | null};

export type HttpCommentsAdapterOptions = {
  /**
   * Server origin, e.g. `https://comments.example.com`. Use `''` for the same
   * origin (the Vite dev proxy in the sandbox).
   */
  baseUrl: string;
  /** Static headers or a function evaluated per request, e.g. an auth token. */
  headers?:
    | Record<string, string>
    | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Injectable for tests or non-browser runtimes. Defaults to global fetch. */
  fetch?: typeof fetch;
};

export class CommentsApiError extends Error {
  status: number;
  body: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = 'CommentsApiError';
    this.status = status;
    this.body = body;
  }
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * A ready-made adapter for the HTTP API shipped in `packages/server`.
 * Point it at a different origin to fetch comments from a separate service
 * that implements the same contract.
 */
export function createHttpCommentsAdapter(
  options: HttpCommentsAdapterOptions,
): CommentsAdapter {
  const baseUrl = trimBaseUrl(options.baseUrl);
  const doFetch = options.fetch ?? globalThis.fetch;

  async function request<T>(
    path: string,
    init?: RequestInit,
    signal?: AbortSignal,
  ): Promise<T> {
    const dynamicHeaders =
      typeof options.headers === 'function'
        ? await options.headers()
        : (options.headers ?? {});
    const headers = new Headers(dynamicHeaders);
    if (init?.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: signal ?? init?.signal,
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw error;
      }
      throw new CommentsApiError(
        0,
        `Could not reach the comments API: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const body = await readBody(response);
    if (!response.ok) {
      const message =
        body !== null &&
        typeof body === 'object' &&
        'error' in body &&
        typeof (body as {error?: unknown}).error === 'string'
          ? (body as {error: string}).error
          : `Comments request failed with status ${response.status}`;
      throw new CommentsApiError(response.status, message, body);
    }
    return body as T;
  }

  function assertNextCursor(cursor: unknown, previous: number): number | null {
    if (cursor === null || cursor === undefined) return null;
    if (!Number.isSafeInteger(cursor) || (cursor as number) <= previous) {
      throw new CommentsApiError(502,'Comments API returned an invalid pagination cursor');
    }
    return cursor as number;
  }

  async function listReplies(
    documentId: string,
    threadId: string,
    initialCursor: number | null,
    signal?: AbortSignal,
  ): Promise<CommentThread['replies']> {
    const replies: CommentThread['replies'] = [];
    let cursor = initialCursor;
    while (cursor !== null) {
      const result = await request<{replies: CommentThread['replies']; nextCursor?: number | null}>(
        `/api/documents/${encodeURIComponent(documentId)}/comments/${encodeURIComponent(threadId)}/replies?cursor=${cursor}`,
        undefined,
        signal,
      );
      replies.push(...result.replies);
      cursor = assertNextCursor(result.nextCursor,cursor);
    }
    return replies;
  }

  return {
    async list(documentId, signal) {
      const pending: Array<{thread: CommentThread; replyCursor: number | null | undefined}> = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const suffix = cursor === 0 ? '' : `?cursor=${cursor}`;
        const result = await request<{threads: HttpCommentThread[]; nextCursor?: number | null}>(
          `/api/documents/${encodeURIComponent(documentId)}/comments${suffix}`,
          undefined,
          signal,
        );
        for (const item of result.threads) {
          const {nextReplyCursor, ...thread} = item;
          pending.push({thread,replyCursor: nextReplyCursor});
        }
        cursor = assertNextCursor(result.nextCursor,cursor);
      }
      for (const pendingThread of pending) {
        if (pendingThread.replyCursor !== null && pendingThread.replyCursor !== undefined) {
          pendingThread.thread.replies = [
            ...pendingThread.thread.replies,
            ...await listReplies(documentId,pendingThread.thread.id,pendingThread.replyCursor,signal),
          ];
        }
      }
      return pending.map(({thread}) => thread);
    },

    async create(documentId, input) {
      const result = await request<{thread: CommentThread}>(
        `/api/documents/${encodeURIComponent(documentId)}/comments`,
        {
          method: 'POST',
          body: JSON.stringify(input satisfies CreateCommentInput),
        },
      );
      return result.thread;
    },

    async reply(documentId, threadId, input) {
      const result = await request<{thread: CommentThread}>(
        `/api/documents/${encodeURIComponent(documentId)}/comments/${encodeURIComponent(
          threadId,
        )}/replies`,
        {
          method: 'POST',
          body: JSON.stringify(input satisfies CreateReplyInput),
        },
      );
      return result.thread;
    },

    async setResolved(documentId, threadId, resolved) {
      const result = await request<{thread: CommentThread}>(
        `/api/documents/${encodeURIComponent(documentId)}/comments/${encodeURIComponent(
          threadId,
        )}`,
        {
          method: 'PATCH',
          body: JSON.stringify({resolved}),
        },
      );
      return result.thread;
    },

    async remove(documentId, threadId) {
      await request<void>(
        `/api/documents/${encodeURIComponent(documentId)}/comments/${encodeURIComponent(
          threadId,
        )}`,
        {method: 'DELETE'},
      );
    },
  };
}
