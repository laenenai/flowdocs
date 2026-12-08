import {useEffect, useRef, useState} from 'react';
import {isTokenSyncUnauthorizedClose} from './tokenSyncClose';
import type {CollaborationSession} from './useCollaborationSession';
import type {CollaborativeUser, EditorStatus} from './types';

export type PresenceEntry = {
  clientId: number;
  name: string;
  color: string;
};

export type ProviderStatusInput = {
  authenticationFailed: boolean;
  authenticated: boolean;
  socketStatus: string;
  synced: boolean;
};

/**
 * The connection badge describes the document connection, not just the
 * (possibly shared) websocket. A socket can be open while this provider was
 * rejected during authentication or is still waiting for its first sync; in
 * both cases "Connected" would be a lie.
 */
export function deriveEditorStatus({
  authenticationFailed,
  authenticated,
  socketStatus,
  synced,
}: ProviderStatusInput): EditorStatus {
  if (authenticationFailed) {
    return 'unauthorized';
  }
  if (socketStatus === 'disconnected') {
    return 'disconnected';
  }
  if (socketStatus !== 'connected') {
    return 'connecting';
  }
  if (!authenticated || !synced) {
    return 'connecting';
  }
  return 'connected';
}

function readProviderStatus(
  provider: CollaborationSession['provider'],
): EditorStatus {
  return deriveEditorStatus({
    authenticationFailed: false,
    authenticated: provider.isAuthenticated,
    socketStatus: provider.configuration.websocketProvider.status,
    synced: provider.isSynced,
  });
}

/**
 * Subscribes to the Hocuspocus provider's status, authentication, and sync
 * events. The badge and the public `onStatusChange` callback both consume the
 * returned status.
 */
export function useProviderStatus(
  session: CollaborationSession,
  onStatusChange?: (status: EditorStatus) => void,
  onError?: (error: Error) => void,
): EditorStatus {
  const [status, setStatus] = useState<EditorStatus>(() =>
    readProviderStatus(session.provider),
  );
  const onStatusChangeRef = useRef(onStatusChange);
  const onErrorRef = useRef(onError);
  const authFailedRef = useRef(false);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    const {provider} = session;
    authFailedRef.current = false;

    // Read the current state as well as listening: the provider may have
    // connected and authenticated between session creation and this effect.
    const update = () => {
      setStatus(
        deriveEditorStatus({
          authenticationFailed: authFailedRef.current,
          authenticated: provider.isAuthenticated,
          socketStatus: provider.configuration.websocketProvider.status,
          synced: provider.isSynced,
        }),
      );
    };

    update();

    const handleStatus = () => {
      update();
    };

    const handleAuthenticated = () => {
      authFailedRef.current = false;
      update();
    };

    const handleAuthenticationFailed = ({reason}: {reason: string}) => {
      authFailedRef.current = true;
      update();
      onErrorRef.current?.(
        new Error(
          reason
            ? `Collaboration authentication failed: ${reason}`
            : 'Collaboration authentication failed.',
        ),
      );
    };

    const handleSynced = () => {
      update();
    };

    const handleClose = ({
      event,
    }: {
      event?: {code?: number; reason?: string};
    }) => {
      // A rejected in-place token sync arrives as an ordinary-looking close
      // (code 1000) carrying the server's reason. It is an authentication
      // failure, not a benign shutdown, so surface it as `unauthorized`.
      if (isTokenSyncUnauthorizedClose(event)) {
        authFailedRef.current = true;
        update();
        onErrorRef.current?.(
          new Error(
            'Collaboration authentication failed: the refreshed token was rejected.',
          ),
        );
        return;
      }
      // The provider clears isAuthenticated/isSynced before forwarding close,
      // so recompute instead of leaving a stale "Connected" badge.
      update();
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
    provider.on('authenticated', handleAuthenticated);
    provider.on('authenticationFailed', handleAuthenticationFailed);
    provider.on('synced', handleSynced);
    provider.on('close', handleClose);

    return () => {
      provider.off('status', handleStatus);
      provider.off('authenticated', handleAuthenticated);
      provider.off('authenticationFailed', handleAuthenticationFailed);
      provider.off('synced', handleSynced);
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
