import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MentionsConfig } from 'flowdoc';
import { ApiError } from '../api/client';
import { searchMentionCandidates } from '../api/app';

export type UseMentionCandidatesResult = {
  config?: MentionsConfig;
  notAMember: boolean;
  error: string | null;
};

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function useMentionCandidates(
  documentId: string,
  isMember: boolean,
): UseMentionCandidatesResult {
  const [notAMember, setNotAMember] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const documentRef = useRef(documentId);
  const generationRef = useRef(0);

  if (documentRef.current !== documentId) {
    documentRef.current = documentId;
    generationRef.current += 1;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setNotAMember(false);
    setError(null);
  }, [documentId, isMember]);

  const search = useCallback(
    async (query: string, signal?: AbortSignal) => {
      if (documentId === '') return [];
      const generation = generationRef.current;
      try {
        const people = await searchMentionCandidates(documentId, query, signal);
        if (mountedRef.current && generationRef.current === generation) {
          setNotAMember(false);
          setError(null);
        }
        return people;
      } catch (cause) {
        if (mountedRef.current && generationRef.current === generation) {
          const membershipDenied =
            cause instanceof ApiError &&
            cause.status === 403 &&
            typeof cause.body === 'object' &&
            cause.body !== null &&
            'error' in cause.body &&
            cause.body.error === 'NotAMember';
          if (membershipDenied) {
            setNotAMember(true);
            setError(null);
          } else {
            setError(errorMessage(cause));
          }
        }
        return [];
      }
    },
    [documentId],
  );

  const config = useMemo<MentionsConfig | undefined>(() => {
    if (documentId === '' || !isMember || notAMember) {
      return undefined;
    }
    return { search, maxResults: 8 };
  }, [documentId, isMember, notAMember, search]);

  return { config, notAMember, error };
}
