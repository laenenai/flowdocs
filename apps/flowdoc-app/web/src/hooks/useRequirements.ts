import {useCallback, useEffect, useRef, useState} from 'react';
import {getRequirements} from '../api/client';
import {describeRequirementsError} from '../api/requirements';
import type {RequirementsProjection} from '../api/types';

export type UseRequirementsOptions = {
  /**
   * Drives the fetch. The document page mints the API token before it has a
   * document id, so callers pass `false` until the token and document are
   * both ready; a request issued earlier would 401.
   */
  enabled?: boolean;
  /** Poll interval while the tab is visible. Defaults to 10 seconds. */
  pollIntervalMs?: number;
};

export type UseRequirementsResult = {
  projection: RequirementsProjection | null;
  loading: boolean;
  error: string | null;
  /** Re-reads the projection now; rejects so callers can report a failed refresh. */
  refresh: () => Promise<void>;
};

/**
 * Owns the one requirements projection for a document page. It fetches on
 * document change, polls while the tab is visible, refreshes on focus, and
 * discards any response whose document or request is no longer current so an
 * unmount can never set state. Whichever request is current when it settles
 * also clears `loading`, so a superseded initial fetch cannot strand it.
 */
export function useRequirements(
  documentId: string | null | undefined,
  {enabled = true, pollIntervalMs = 10000}: UseRequirementsOptions = {},
): UseRequirementsResult {
  const [projection, setProjection] =
    useState<RequirementsProjection | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const documentRef = useRef<string | null>(documentId ?? null);
  const enabledRef = useRef(enabled);
  const requestRef = useRef(0);

  documentRef.current = documentId ?? null;
  enabledRef.current = enabled;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Invalidate every in-flight request on unmount.
      requestRef.current += 1;
    };
  }, []);

  const fetchProjection = useCallback(
    async (targetId: string, requestId: number): Promise<void> => {
      try {
        const next = await getRequirements(targetId);
        if (
          mountedRef.current &&
          requestRef.current === requestId &&
          documentRef.current === targetId
        ) {
          setProjection(next);
          setError(null);
        }
      } catch (cause) {
        if (
          mountedRef.current &&
          requestRef.current === requestId &&
          documentRef.current === targetId
        ) {
          setError(describeRequirementsError(cause));
        }
        throw cause;
      } finally {
        // Whichever request is still current when it settles owns the
        // loading flag, so a superseded initial fetch can never strand it.
        if (
          mountedRef.current &&
          requestRef.current === requestId &&
          documentRef.current === targetId
        ) {
          setLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!enabled || documentId === null || documentId === undefined) {
      requestRef.current += 1;
      setProjection(null);
      setError(null);
      setLoading(false);
      return;
    }

    requestRef.current += 1;
    const requestId = requestRef.current;
    setProjection(null);
    setError(null);
    setLoading(true);

    void fetchProjection(documentId, requestId).catch(() => undefined);
  }, [documentId, enabled, fetchProjection]);

  const refresh = useCallback(async (): Promise<void> => {
    const targetId = documentRef.current;
    if (!mountedRef.current || !enabledRef.current || targetId === null) {
      return;
    }
    requestRef.current += 1;
    await fetchProjection(targetId, requestRef.current);
  }, [fetchProjection]);

  useEffect(() => {
    if (!enabled || documentId === null || documentId === undefined) {
      return;
    }

    const poll = () => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      requestRef.current += 1;
      void fetchProjection(documentId, requestRef.current).catch(
        () => undefined,
      );
    };
    const interval = window.setInterval(poll, pollIntervalMs);

    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [documentId, enabled, pollIntervalMs, fetchProjection]);

  return {projection, loading, error, refresh};
}
