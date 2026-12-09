import {HocuspocusProvider} from '@hocuspocus/provider';
import type {Provider as LexicalProvider} from '@lexical/yjs';
import {useEffect, useRef, useState} from 'react';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';
import type {CollaborationSocket} from './collaborationSocket';
import {isTokenSyncUnauthorizedClose} from './tokenSyncClose';

export type CollaborationSession = {
  doc: Y.Doc;
  awareness: Awareness;
  provider: HocuspocusProvider;
  /** The same provider, narrowed to the interface Lexical's plugin uses. */
  lexicalProvider: LexicalProvider;
};

function toError(value: unknown): Error {
  if (value instanceof Error) {
    return value;
  }
  if (typeof value === 'string') {
    return new Error(value);
  }
  return new Error('Unknown collaboration error');
}

/** The browser WebSocket readyState value for an open transport. */
const WEB_SOCKET_OPEN = 1;

function releaseProvider(
  provider: HocuspocusProvider,
  socket: CollaborationSocket | null,
): void {
  if (socket === null) {
    provider.destroy();
    return;
  }

  const providerMap = socket.configuration?.providerMap;
  const registered = providerMap?.get(provider.effectiveName);

  if (providerMap !== undefined && registered !== undefined && registered !== provider) {
    // The name belongs to a newer provider with the same document name. A
    // detach would send a close for that name and remove the incumbent's
    // routing entry, so isolate the map while releasing this stale provider.
    socket.configuration.providerMap = new Map();
    try {
      provider.destroy();
    } finally {
      socket.configuration.providerMap = providerMap;
    }
    return;
  }

  // A detached provider normally sends a CloseMessage for its document. That
  // is only safe while the raw transport is open: otherwise the message is
  // queued and replayed after the next reconnect, where it can close the
  // replacement provider's document connection for the same name. `status`
  // alone can lag the transport close, so check the WebSocket readyState too.
  const canSendClose =
    socket.status === 'connected' &&
    socket.webSocket?.readyState === WEB_SOCKET_OPEN;
  if (providerMap !== undefined && registered === provider && !canSendClose) {
    // There is no live document connection to close while the socket is down,
    // so drop the name first; the provider's own detach becomes a no-op.
    providerMap.delete(provider.effectiveName);
  }
  provider.destroy();
}

function destroyAfterFailedAttach(
  provider: HocuspocusProvider,
  socket: CollaborationSocket,
): void {
  const providerMap = socket.configuration.providerMap;
  const registeredProvider = providerMap.get(provider.effectiveName);
  if (registeredProvider !== undefined && registeredProvider !== provider) {
    // Provider destruction removes its socket listeners and detaches by name.
    // A duplicate-name attach failure leaves the incumbent in that name-keyed
    // map, so isolate the map while releasing only the failed provider.
    socket.configuration.providerMap = new Map();
    try {
      provider.destroy();
    } finally {
      socket.configuration.providerMap = providerMap;
    }
    return;
  }
  releaseProvider(provider, socket);
}

/** Bound on in-place token refreshes before the host must recover another way. */
const MAX_TOKEN_REFRESH_ATTEMPTS = 3;

/**
 * Creates one Y.Doc, Awareness instance, and HocuspocusProvider for a
 * document. `token` is the signed document access token passed to Hocuspocus;
 * omit it only in dev mode. They are destroyed together when the document (or
 * component) unmounts.
 *
 * With `socket`, the provider attaches to that page-owned shared websocket
 * instead of opening its own connection. The socket is never destroyed here;
 * the page-level hook that created it owns its lifetime.
 *
 * Provider construction is deferred by one macrotask and cancelled by the
 * effect cleanup. React StrictMode mounts, discards, and re-mounts every
 * component in development, so a provider built synchronously in the effect
 * would be attached to the shared socket by the discarded mount and torn
 * down by its cleanup while the replacement provider races it on the same
 * socket. Deferring means the discarded mount's cleanup runs before anything
 * is constructed. The session is `null` for that one tick; editors already
 * render their loading state.
 *
 * The token is forwarded as a getter over a ref, so a token refresh updates
 * what Hocuspocus reads on the next authentication without recreating the
 * provider (or resyncing the document).
 */
export function useCollaborationSession(
  documentId: string,
  collabUrl: string,
  token?: string,
  onError?: (error: Error) => void,
  socket?: CollaborationSocket | null,
  refreshAccessToken?: () => Promise<string | null | undefined>,
): {session: CollaborationSession | null; error: Error | null} {
  const [session, setSession] = useState<CollaborationSession | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const onErrorRef = useRef(onError);
  const refreshAccessTokenRef = useRef(refreshAccessToken);
  // The ref stores '' when no token is supplied: Hocuspocus types the token
  // getter as `() => string`, and its runtime sends the same empty token for
  // '' as it did for `undefined` (it normalizes with `token ?? ""`).
  const tokenRef = useRef(token ?? '');
  const tokenPropRef = useRef(token);
  if (tokenPropRef.current !== token) {
    tokenPropRef.current = token;
    tokenRef.current = token ?? '';
  }
  // The token most recently sent over the wire. A prop change re-sends only
  // when it actually differs, and an in-place refresh records the new token
  // here so the prop-change effect does not send it twice.
  const lastSentTokenRef = useRef<string | null>(null);
  const authFailureCountRef = useRef(0);
  // Set when a rejected token starts a refresh. Hocuspocus's `onOpen` already
  // runs the initial sync handshake, but a recovery on an existing socket (or
  // after the server closed the document connection) does not, so the next
  // `authenticated` must send SyncStepOne itself.
  const needsSyncAfterRefreshRef = useRef(false);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    refreshAccessTokenRef.current = refreshAccessToken;
  }, [refreshAccessToken]);

  useEffect(() => {
    let cancelled = false;
    let created: CollaborationSession | null = null;

    // One macrotask, cancelled by cleanup, so a discarded mount (StrictMode)
    // or an unmount before the timer fires never constructs a provider.
    const timer = setTimeout(() => {
      if (cancelled) {
        return;
      }

      try {
        const doc = new Y.Doc();
        const awareness = new Awareness(doc);
        let provider: HocuspocusProvider | undefined;

        try {
          if (socket != null) {
            provider = new HocuspocusProvider({
              awareness,
              document: doc,
              name: documentId,
              token: () => tokenRef.current,
              websocketProvider: socket,
            });
            // A provider built on a shared websocket does not manage the
            // socket, so Hocuspocus does not attach it in the constructor.
            // Attach explicitly; the socket's owner drives connect().
            provider.attach();
          } else {
            provider = new HocuspocusProvider({
              awareness,
              document: doc,
              name: documentId,
              token: () => tokenRef.current,
              url: collabUrl,
            });
          }
        } catch (cause) {
          // A constructor can fail before assignment, while attach() can fail
          // after registering listeners on a shared socket. Release whichever
          // pieces this effect actually constructed.
          if (provider !== undefined) {
            if (socket != null) {
              destroyAfterFailedAttach(provider, socket);
            } else {
              provider.destroy();
            }
          }
          awareness.destroy();
          doc.destroy();
          throw cause;
        }

        created = {
          awareness,
          doc,
          lexicalProvider: provider as unknown as LexicalProvider,
          provider,
        };
        lastSentTokenRef.current = tokenRef.current;
        authFailureCountRef.current = 0;
        setSession(created);
        setError(null);
      } catch (cause) {
        const nextError = toError(cause);
        setSession(null);
        setError(nextError);
        onErrorRef.current?.(nextError);
      }
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (created !== null) {
        // provider.destroy() also tears down its awareness listeners; call
        // awareness.destroy() explicitly so the lifecycle is obvious and
        // complete even if that implementation detail changes. A shared
        // socket is only detached here; its owner destroys it.
        releaseProvider(created.provider, socket ?? null);
        created.awareness.destroy();
        // Never leave a destroyed session in state for the tick before the
        // replacement provider exists; the editor renders a loading state.
        setSession(null);
      }
    };
  }, [collabUrl, documentId, socket]);

  // A host-supplied token refresh updates the getter, then re-authenticates
  // over the existing connection. No provider or Y.Doc is recreated, so
  // unsynced local edits survive and the document is not resynced.
  useEffect(() => {
    if (session === null) {
      return;
    }
    const nextToken = token ?? '';
    if (lastSentTokenRef.current === nextToken) {
      return;
    }
    lastSentTokenRef.current = nextToken;
    if (
      session.provider.configuration.websocketProvider.status !== 'connected'
    ) {
      // The next open sends auth with the ref's current token; queueing a
      // duplicate handshake here would only add noise.
      return;
    }
    void session.provider.sendToken().catch((cause: unknown) => {
      onErrorRef.current?.(toError(cause));
    });
  }, [session, token]);

  // Recover from an expired/revoked or rejected token without making the host
  // recreate the editor: ask for a fresh token and send it on the live socket.
  // The attempt cap keeps a permanently invalid token from minting forever.
  useEffect(() => {
    if (session === null) {
      return;
    }
    const {provider} = session;
    let cancelled = false;

    const recoverFromRejectedToken = () => {
      const refresh = refreshAccessTokenRef.current;
      if (
        refresh === undefined ||
        authFailureCountRef.current >= MAX_TOKEN_REFRESH_ATTEMPTS
      ) {
        return;
      }
      authFailureCountRef.current += 1;
      needsSyncAfterRefreshRef.current = true;
      void (async () => {
        try {
          const next = await refresh();
          if (cancelled || next === null || next === undefined || next === '') {
            return;
          }
          if (next === tokenRef.current) {
            return;
          }
          tokenRef.current = next;
          lastSentTokenRef.current = next;
          await provider.sendToken();
        } catch (cause) {
          if (!cancelled) {
            onErrorRef.current?.(toError(cause));
          }
        }
      })();
    };

    const handleAuthenticationFailed = () => {
      recoverFromRejectedToken();
    };

    // A rejected in-place token sync makes the server close the document
    // connection (Hocuspocus sends a CLOSE message with code 1000 and our
    // reason) rather than emitting `authenticationFailed`. Recover the same
    // way; the later `authenticated` must also restart sync because the old
    // document connection and its queued SyncStepOne are gone.
    const handleClose = ({
      event,
    }: {
      event?: {code?: number; reason?: string};
    }) => {
      if (isTokenSyncUnauthorizedClose(event)) {
        recoverFromRejectedToken();
      }
    };

    const handleAuthenticated = () => {
      authFailureCountRef.current = 0;
      if (!needsSyncAfterRefreshRef.current) {
        return;
      }
      needsSyncAfterRefreshRef.current = false;
      // A normal first connection already synced in Hocuspocus's `onOpen`;
      // never send a redundant SyncStepOne.
      if (!provider.isSynced) {
        provider.startSync();
      }
    };

    provider.on('authenticationFailed', handleAuthenticationFailed);
    provider.on('authenticated', handleAuthenticated);
    provider.on('close', handleClose);

    return () => {
      cancelled = true;
      provider.off('authenticationFailed', handleAuthenticationFailed);
      provider.off('authenticated', handleAuthenticated);
      provider.off('close', handleClose);
    };
  }, [session]);

  return {error, session};
}
