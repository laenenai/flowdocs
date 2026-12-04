import {useEffect, useRef, useState} from 'react';
import type {CollaborationSession} from './useCollaborationSession';
import type {CollaborativeUser, EditorStatus} from './types';

export type PresenceEntry = {
  clientId: number;
  name: string;
  color: string;
};

function toEditorStatus(status: string): EditorStatus {
  if (status === 'connected') {
    return 'connected';
  }
  if (status === 'disconnected') {
    return 'disconnected';
  }
  return 'connecting';
}

/**
 * Subscribes to the Hocuspocus provider's status and error events. The badge
 * and the public `onStatusChange` callback both consume the returned status.
 */
export function useProviderStatus(
  session: CollaborationSession,
  onStatusChange?: (status: EditorStatus) => void,
  onError?: (error: Error) => void,
): EditorStatus {
  const [status, setStatus] = useState<EditorStatus>(() =>
    toEditorStatus(session.provider.configuration.websocketProvider.status),
  );
  const onStatusChangeRef = useRef(onStatusChange);
  const onErrorRef = useRef(onError);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    const {provider} = session;

    // Read the current socket state as well as listening: the provider may
    // have connected in the time between session creation and this effect.
    setStatus(
      toEditorStatus(provider.configuration.websocketProvider.status),
    );

    const handleStatus = ({status: nextStatus}: {status: string}) => {
      setStatus(toEditorStatus(nextStatus));
    };

    const handleAuthenticationFailed = ({reason}: {reason: string}) => {
      onErrorRef.current?.(
        new Error(
          reason
            ? `Collaboration authentication failed: ${reason}`
            : 'Collaboration authentication failed.',
        ),
      );
    };

    const handleClose = ({
      event,
    }: {
      event?: {code?: number; reason?: string};
    }) => {
      if (event?.code === 1000) {
        return;
      }
      const details =
        event?.reason && event.reason.length > 0
          ? `: ${event.reason}`
          : event?.code !== undefined
            ? ` (code ${event.code})`
            : '';
      onErrorRef.current?.(
        new Error(`Collaboration connection closed${details}.`),
      );
    };

    provider.on('status', handleStatus);
    provider.on('authenticationFailed', handleAuthenticationFailed);
    provider.on('close', handleClose);

    return () => {
      provider.off('status', handleStatus);
      provider.off('authenticationFailed', handleAuthenticationFailed);
      provider.off('close', handleClose);
    };
  }, [session]);

  useEffect(() => {
    onStatusChangeRef.current?.(status);
  }, [status]);

  return status;
}

function readPresence(
  session: CollaborationSession,
  user: CollaborativeUser,
): PresenceEntry[] {
  const seen = new Set<number>();
  const entries: PresenceEntry[] = [];
  const awareness = session.provider.awareness ?? session.awareness;

  // getStates() is keyed by client id, so iterating it and guarding with a Set
  // gives us one entry per client even if awareness events fire repeatedly.
  for (const [clientId, state] of awareness.getStates()) {
    if (seen.has(clientId)) {
      continue;
    }
    seen.add(clientId);

    const name =
      typeof state.name === 'string' && state.name.trim().length > 0
        ? state.name
        : null;
    if (name === null) {
      continue;
    }

    entries.push({
      clientId,
      color: typeof state.color === 'string' ? state.color : user.color,
      name,
    });
  }

  // Awareness state is only published once the collaboration plugin mounts,
  // so show the local user immediately as well.
  const localClientId = session.awareness.clientID;
  if (!seen.has(localClientId)) {
    entries.push({
      clientId: localClientId,
      color: user.color,
      name: user.name,
    });
  }

  entries.sort((a, b) => {
    if (a.clientId === localClientId) {
      return -1;
    }
    if (b.clientId === localClientId) {
      return 1;
    }
    return a.name.localeCompare(b.name);
  });

  return entries;
}

/**
 * Live presence list derived from the provider's awareness states and kept in
 * sync through the awareness `change` / `update` events.
 */
export function usePresence(
  session: CollaborationSession,
  user: CollaborativeUser,
): PresenceEntry[] {
  const [entries, setEntries] = useState<PresenceEntry[]>([]);
  const {color, name} = user;

  useEffect(() => {
    const {awareness} = session;

    const refresh = () => {
      setEntries(readPresence(session, {color, name}));
    };

    refresh();
    awareness.on('change', refresh);
    awareness.on('update', refresh);

    return () => {
      awareness.off('change', refresh);
      awareness.off('update', refresh);
    };
  }, [color, name, session]);

  return entries;
}
