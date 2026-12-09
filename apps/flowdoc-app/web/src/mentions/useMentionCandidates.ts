import { useCallback, useEffect, useMemo, useState } from 'react';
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

  useEffect(() => {
    setNotAMember(false);
    setError(null);
  }, [documentId, isMember]);

  const search = useCallback(
    async (query: string, signal?: AbortSignal) => {
      try {
        const people = await searchMentionCandidates(documentId, query, signal);
        setNotAMember(false);
        setError(null);
        return people;
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 403) {
          setNotAMember(true);
          setError(null);
        } else {
          setError(errorMessage(cause));
        }
        return [];
      }
    },
    [documentId],
  );

  const config = useMemo<MentionsConfig | undefined>(() => {
    if (!isMember || notAMember) {
      return undefined;
    }
    return { search, maxResults: 8 };
  }, [isMember, notAMember, search]);

  return { config, notAMember, error };
}
