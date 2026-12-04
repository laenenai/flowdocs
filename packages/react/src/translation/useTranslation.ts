import {useCallback, useEffect, useRef, useState} from 'react';
import type {
  TranslateOptions,
  TranslationAdapter,
  TranslationSnapshot,
} from './types';

export type UseTranslationResult = {
  snapshot: TranslationSnapshot | null;
  /** True while the initial/cached snapshot is being loaded. */
  loading: boolean;
  error: Error | null;
  /** Force a translation refresh and return the new snapshot. */
  translate: (options?: TranslateOptions) => Promise<TranslationSnapshot>;
  /** Re-read the cached snapshot from the backend. */
  refresh: () => void;
  /** Delete the cached snapshot. */
  remove: () => Promise<void>;
};

function toError(value: unknown): Error {
  return value instanceof Error
    ? value
    : new Error('Unknown translation error');
}

/**
 * Loads and refreshes a translation snapshot through an injected adapter.
 * The hook never reads the collaborative document itself; the server owns the
 * source markdown and the block-level cache.
 */
export function useTranslation(
  adapter: TranslationAdapter,
  documentId: string,
  language: string,
): UseTranslationResult {
  const [snapshot, setSnapshot] = useState<TranslationSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const mountedRef = useRef(true);
  const operationRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const operation = ++operationRef.current;

    setSnapshot((current) =>
      current !== null &&
      current.documentId === documentId &&
      current.language === language
        ? current
        : null,
    );
    setLoading(true);
    setError(null);

    adapter.get(documentId, language, controller.signal).then(
      (next) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          operation !== operationRef.current
        ) {
          return;
        }
        setSnapshot(next);
        setLoading(false);
      },
      (cause) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          operation !== operationRef.current
        ) {
          return;
        }
        setError(toError(cause));
        setLoading(false);
      },
    );

    return () => {
      controller.abort();
    };
  }, [adapter, documentId, language, refreshNonce]);

  const refresh = useCallback(() => {
    setRefreshNonce((value) => value + 1);
  }, []);

  const translate = useCallback(
    async (options?: TranslateOptions) => {
      const operation = ++operationRef.current;
      setError(null);
      try {
        const next = await adapter.translate(documentId, language, options);
        if (mountedRef.current && operation === operationRef.current) {
          setSnapshot(next);
          setLoading(false);
        }
        return next;
      } catch (cause) {
        const nextError = toError(cause);
        if (mountedRef.current && operation === operationRef.current) {
          setError(nextError);
          setLoading(false);
        }
        throw nextError;
      }
    },
    [adapter, documentId, language],
  );

  const remove = useCallback(async () => {
    const operation = ++operationRef.current;
    setError(null);
    try {
      await adapter.remove(documentId, language);
      if (mountedRef.current && operation === operationRef.current) {
        setSnapshot(null);
        setLoading(false);
      }
    } catch (cause) {
      const nextError = toError(cause);
      if (mountedRef.current && operation === operationRef.current) {
        setError(nextError);
        setLoading(false);
      }
      throw nextError;
    }
  }, [adapter, documentId, language]);

  return {
    error,
    loading,
    refresh,
    remove,
    snapshot,
    translate,
  };
}
