import {useCallback, useEffect, useRef, useState} from 'react';
import type {
  CommentThread,
  CommentsAdapter,
  CreateCommentInput,
  CreateReplyInput,
} from './types';

export type UseCommentsResult = {
  threads: CommentThread[];
  loading: boolean;
  error: Error | null;
  refresh: () => void;
  createThread: (input: CreateCommentInput) => Promise<CommentThread>;
  reply: (threadId: string, input: CreateReplyInput) => Promise<CommentThread>;
  setResolved: (threadId: string, resolved: boolean) => Promise<CommentThread>;
  removeThread: (threadId: string) => Promise<void>;
};

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error('Unknown comments error');
}

function replaceThread(
  threads: CommentThread[],
  next: CommentThread,
): CommentThread[] {
  const index = threads.findIndex((thread) => thread.id === next.id);
  if (index === -1) {
    return [...threads, next];
  }
  const copy = threads.slice();
  copy[index] = next;
  return copy;
}

/** Coalescing window for bursts of live comment events before a refresh. */
const EVENT_REFRESH_DEBOUNCE_MS = 100;

/**
 * Loads and mutates comment threads through an injected adapter. The adapter
 * can talk to any server; the editor only keeps the mark ids in the document.
 * When the adapter offers `subscribe`, live events trigger one debounced
 * refresh per burst; polling (if configured) remains the fallback.
 */
export function useComments(
  adapter: CommentsAdapter | null,
  documentId: string,
  pollIntervalMs = 0,
): UseCommentsResult {
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [loading, setLoading] = useState(adapter !== null);
  const [error, setError] = useState<Error | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (adapter === null) {
      setThreads([]);
      setLoading(false);
      setError(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const load = async (showLoading: boolean) => {
      if (showLoading) {
        setLoading(true);
      }
      try {
        const next = await adapter.list(documentId, controller.signal);
        if (!cancelled && mountedRef.current) {
          setThreads(next);
          setError(null);
        }
      } catch (cause) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        if (mountedRef.current) {
          setError(toError(cause));
        }
      } finally {
        if (!cancelled && mountedRef.current) {
          setLoading(false);
        }
      }
    };

    void load(true);

    let interval: ReturnType<typeof setInterval> | null = null;
    if (pollIntervalMs > 0) {
      interval = setInterval(() => {
        void load(false);
      }, pollIntervalMs);
    }

    return () => {
      cancelled = true;
      controller.abort();
      if (interval !== null) {
        clearInterval(interval);
      }
    };
  }, [adapter, documentId, pollIntervalMs, refreshNonce]);

  const refresh = useCallback(() => {
    setRefreshNonce((value) => value + 1);
  }, []);

  // Live events, when the adapter supports them: subscribe on mount and
  // coalesce each burst of events into a single debounced refresh. Polling,
  // if configured, keeps running either way, so a missing subscribe or a
  // stream that fails to start falls back to it.
  useEffect(() => {
    if (adapter === null || adapter.subscribe === undefined) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        if (mountedRef.current) {
          refresh();
        }
      }, EVENT_REFRESH_DEBOUNCE_MS);
    };

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = adapter.subscribe(documentId, scheduleRefresh);
    } catch {
      // A live stream that cannot even start must not crash the editor;
      // the poll interval, if any, keeps the threads fresh instead.
    }

    return () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      unsubscribe?.();
    };
  }, [adapter, documentId, refresh]);

  const createThread = useCallback(
    async (input: CreateCommentInput) => {
      if (adapter === null) {
        throw new Error('Comments are not configured');
      }
      const thread = await adapter.create(documentId, input);
      if (mountedRef.current) {
        setThreads((current) => replaceThread(current, thread));
      }
      return thread;
    },
    [adapter, documentId],
  );

  const reply = useCallback(
    async (threadId: string, input: CreateReplyInput) => {
      if (adapter === null) {
        throw new Error('Comments are not configured');
      }
      const thread = await adapter.reply(documentId, threadId, input);
      if (mountedRef.current) {
        setThreads((current) => replaceThread(current, thread));
      }
      return thread;
    },
    [adapter, documentId],
  );

  const setResolved = useCallback(
    async (threadId: string, resolved: boolean) => {
      if (adapter === null) {
        throw new Error('Comments are not configured');
      }
      const thread = await adapter.setResolved(documentId, threadId, resolved);
      if (mountedRef.current) {
        setThreads((current) => replaceThread(current, thread));
      }
      return thread;
    },
    [adapter, documentId],
  );

  const removeThread = useCallback(
    async (threadId: string) => {
      if (adapter === null) {
        throw new Error('Comments are not configured');
      }
      await adapter.remove(documentId, threadId);
      if (mountedRef.current) {
        setThreads((current) =>
          current.filter((thread) => thread.id !== threadId),
        );
      }
    },
    [adapter, documentId],
  );

  return {
    createThread,
    error,
    loading,
    refresh,
    removeThread,
    reply,
    setResolved,
    threads,
  };
}
