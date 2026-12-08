import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchCollabToken } from '../api/collab';

const REFRESH_BEFORE_EXPIRY_MS = 60_000;
const MIN_REFRESH_DELAY_MS = 1_000;

type RefreshResult = string | null | undefined;

type InFlightRequest = {
  documentId: string;
  promise: Promise<RefreshResult>;
};

/** Owns a document token, including proactive and editor-requested refreshes. */
export function useCollabToken(documentId: string): {
  token: string | null;
  error: Error | null;
  refresh: () => Promise<RefreshResult>;
} {
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const timerRef = useRef<number | null>(null);
  const inFlightRef = useRef<InFlightRequest | null>(null);
  const currentDocumentRef = useRef(documentId);
  const generationRef = useRef(0);
  const refreshRef = useRef<() => Promise<RefreshResult>>(async () => undefined);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const refresh = useCallback((): Promise<RefreshResult> => {
    if (documentId === '') {
      return Promise.resolve(undefined);
    }

    const inFlight = inFlightRef.current;
    if (inFlight?.documentId === documentId) {
      return inFlight.promise;
    }

    clearTimer();
    const generation = generationRef.current;
    const request = fetchCollabToken(documentId)
      .then((issued): RefreshResult => {
        const isCurrent =
          generationRef.current === generation &&
          currentDocumentRef.current === documentId;
        if (!isCurrent) {
          return undefined;
        }

        setToken(issued.token);
        setError(null);
        const delay = Math.max(
          MIN_REFRESH_DELAY_MS,
          Date.parse(issued.expiresAt) - Date.now() - REFRESH_BEFORE_EXPIRY_MS,
        );
        timerRef.current = window.setTimeout(() => {
          void refreshRef.current();
        }, delay);
        return issued.token;
      })
      .catch((failure: unknown): RefreshResult => {
        const isCurrent =
          generationRef.current === generation &&
          currentDocumentRef.current === documentId;
        if (isCurrent) {
          setError(
            failure instanceof Error ? failure : new Error(String(failure)),
          );
        }
        return null;
      })
      .finally(() => {
        if (inFlightRef.current?.promise === request) {
          inFlightRef.current = null;
        }
      });

    inFlightRef.current = { documentId, promise: request };
    return request;
  }, [clearTimer, documentId]);

  refreshRef.current = refresh;

  useEffect(() => {
    generationRef.current += 1;
    currentDocumentRef.current = documentId;
    clearTimer();
    setToken(null);
    setError(null);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };

    if (documentId !== '') {
      document.addEventListener('visibilitychange', handleVisibility);
      void refresh();
    }

    return () => {
      // Invalidate both the scheduled timer and any unresolved fetch. A late
      // response for this document must not update a newer page or an
      // unmounted component.
      generationRef.current += 1;
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
      if (inFlightRef.current?.documentId === documentId) {
        inFlightRef.current = null;
      }
    };
  }, [clearTimer, documentId, refresh]);

  return { token, error, refresh };
}
