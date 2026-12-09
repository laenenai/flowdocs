import type {
  CommentAnchor,
  CommentEvent,
  CommentThread,
  CommentsAdapter,
  CreateCommentInput,
  CreateReplyInput,
} from './types';

type HttpCommentThread = CommentThread & {nextReplyCursor?: number | null};

function parseCommentAnchor(value: unknown): CommentAnchor | null {
  if (value === null || typeof value !== 'object') return null;
  const anchor = value as {
    kind?: unknown;
    assetId?: unknown;
    x?: unknown;
    y?: unknown;
    annotationId?: unknown;
    page?: unknown;
  };
  if (anchor.kind === 'text') return {kind: 'text'};
  if (
    anchor.kind === 'image' &&
    typeof anchor.assetId === 'string' && anchor.assetId.length > 0 &&
    typeof anchor.x === 'number' && Number.isFinite(anchor.x) &&
    anchor.x >= 0 && anchor.x <= 1 &&
    typeof anchor.y === 'number' && Number.isFinite(anchor.y) &&
    anchor.y >= 0 && anchor.y <= 1
  ) {
    return {kind: 'image', assetId: anchor.assetId, x: anchor.x, y: anchor.y};
  }
  if (
    anchor.kind === 'pdf' &&
    typeof anchor.assetId === 'string' && anchor.assetId.length > 0 &&
    typeof anchor.annotationId === 'string' && anchor.annotationId.length > 0 &&
    typeof anchor.page === 'number' && Number.isInteger(anchor.page) && anchor.page >= 0
  ) {
    return {
      kind: 'pdf',
      assetId: anchor.assetId,
      annotationId: anchor.annotationId,
      page: anchor.page,
    };
  }
  return null;
}

function parseHttpCommentThread(value: unknown): HttpCommentThread | null {
  if (value === null || typeof value !== 'object') return null;
  const anchor = parseCommentAnchor((value as {anchor?: unknown}).anchor);
  if (anchor === null) return null;
  return {...value, anchor} as HttpCommentThread;
}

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
 * Parses one `\n\n`-terminated SSE frame into a `CommentEvent`. `:` comment
 * lines (heartbeats, `: connected`) are ignored, frames for any other event
 * name are dropped, and malformed or partial payloads yield `null` rather
 * than an error — the stream stays open for the next frame.
 */
function parseCommentEventFrame(frame: string): CommentEvent | null {
  let eventName: string | null = null;
  const dataLines: string[] = [];
  for (const line of frame.split('\n')) {
    if (line.length === 0 || line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      eventName = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }
  if (eventName !== 'comments' || dataLines.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join('\n'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return null;
  }
  const {documentId, threadId, kind, at, annotationId} = parsed as {
    documentId?: unknown;
    threadId?: unknown;
    kind?: unknown;
    at?: unknown;
    annotationId?: unknown;
  };
  if (
    typeof documentId !== 'string' ||
    typeof threadId !== 'string' ||
    typeof at !== 'string'
  ) {
    return null;
  }
  if (kind !== 'created' && kind !== 'updated' && kind !== 'deleted') {
    return null;
  }
  const event: CommentEvent = {documentId, threadId, kind, at};
  if (typeof annotationId === 'string' && annotationId.length > 0) {
    event.annotationId = annotationId;
  }
  return event;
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
          const parsed = parseHttpCommentThread(item);
          if (parsed === null) continue;
          const {nextReplyCursor, ...thread} = parsed;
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

    subscribe(documentId, listener, signal) {
      // fetch (not EventSource) keeps the bearer token in the Authorization
      // header; the internal controller lets the returned unsubscribe abort
      // even when the caller supplied no signal of their own.
      const controller = new AbortController();
      let active = true;

      const onCallerAbort = (): void => {
        controller.abort();
      };
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener('abort', onCallerAbort);
        }
      }

      const off = (): void => {
        if (!active) {
          return;
        }
        active = false;
        signal?.removeEventListener('abort', onCallerAbort);
        controller.abort();
      };

      void (async () => {
        try {
          const dynamicHeaders =
            typeof options.headers === 'function'
              ? await options.headers()
              : (options.headers ?? {});
          const response = await doFetch(
            `${baseUrl}/api/documents/${encodeURIComponent(documentId)}/comments/events`,
            {headers: new Headers(dynamicHeaders), signal: controller.signal},
          );
          if (!active || !response.ok || !response.body) {
            return;
          }
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          for (;;) {
            const {done, value} = await reader.read();
            if (done || !active) {
              break;
            }
            buffer += decoder.decode(value, {stream: true});
            let separator = buffer.indexOf('\n\n');
            while (separator !== -1) {
              const frame = buffer.slice(0, separator);
              buffer = buffer.slice(separator + 2);
              const event = parseCommentEventFrame(frame);
              if (event && active) {
                listener(event);
              }
              separator = buffer.indexOf('\n\n');
            }
          }
        } catch {
          // Aborted or the transport dropped mid-frame. Reconnect/fallback
          // handling lives in the polling caller; this stream stays closed.
        }
      })();

      return off;
    },
  };
}
