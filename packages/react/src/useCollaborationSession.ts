import {HocuspocusProvider} from '@hocuspocus/provider';
import type {Provider as LexicalProvider} from '@lexical/yjs';
import {useEffect, useRef, useState} from 'react';
import {Awareness} from 'y-protocols/awareness';
import * as Y from 'yjs';
import type {CollaborationSocket} from './collaborationSocket';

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
  provider.destroy();
}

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
): {session: CollaborationSession | null; error: Error | null} {
  const [session, setSession] = useState<CollaborationSession | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const onErrorRef = useRef(onError);
  // The ref stores '' when no token is supplied: Hocuspocus types the token
  // getter as `() => string`, and its runtime sends the same empty token for
  // '' as it did for `undefined` (it normalizes with `token ?? ""`).
  const tokenRef = useRef(token ?? '');
  tokenRef.current = token ?? '';

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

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
        created.provider.destroy();
        created.awareness.destroy();
        // Never leave a destroyed session in state for the tick before the
        // replacement provider exists; the editor renders a loading state.
        setSession(null);
      }
    };
  }, [collabUrl, documentId, socket]);

  return {error, session};
}
