import { useCallback, useEffect, useRef, useState } from 'react';
import {
  addMember,
  bootstrapMembers,
  removeMember,
  type Member,
} from '../api/app';

export type UseDocumentMembersResult = {
  members: Member[];
  canManage: boolean;
  isMember: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  add: (personId: string) => Promise<void>;
  remove: (personId: string) => Promise<void>;
};

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function useDocumentMembers(
  documentId: string,
  currentPersonId: string,
): UseDocumentMembersResult {
  const [members, setMembers] = useState<Member[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const requestRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);

    try {
      const next = await bootstrapMembers(documentId);
      if (mountedRef.current && requestRef.current === requestId) {
        setMembers(next.members);
        setCanManage(next.canManage);
      }
    } catch (cause) {
      if (mountedRef.current && requestRef.current === requestId) {
        setMembers([]);
        setCanManage(false);
        setError(errorMessage(cause));
      }
    } finally {
      if (mountedRef.current && requestRef.current === requestId) {
        setLoading(false);
      }
    }
  }, [documentId]);

  useEffect(() => {
    setMembers([]);
    setCanManage(false);
    void refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [refresh]);

  const add = useCallback(
    async (personId: string): Promise<void> => {
      try {
        const member = await addMember(documentId, personId);
        if (mountedRef.current) {
          setMembers((current) => [...current, member]);
          setError(null);
        }
      } catch (cause) {
        if (mountedRef.current) {
          setError(errorMessage(cause));
        }
      }
    },
    [documentId],
  );

  const remove = useCallback(
    async (personId: string): Promise<void> => {
      try {
        await removeMember(documentId, personId);
        if (mountedRef.current) {
          setMembers((current) =>
            current.filter((member) => member.id !== personId),
          );
          setError(null);
        }
      } catch (cause) {
        if (mountedRef.current) {
          setError(errorMessage(cause));
        }
      }
    },
    [documentId],
  );

  return {
    members,
    canManage,
    isMember: members.some((member) => member.id === currentPersonId),
    loading,
    error,
    refresh,
    add,
    remove,
  };
}
