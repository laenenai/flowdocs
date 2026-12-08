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
    // A failed duplicate-name provider must not detach the incumbent from the
    // name-keyed map when its own socket listeners are released.
    socket.configuration.providerMap = new Map();
    try {
      provider.destroy();
    } finally {
      socket.configuration.providerMap = providerMap;
    }
  } else {
    provider.destroy();
  }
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

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    let created: CollaborationSession | null = null;

    try {
      const doc = new Y.Doc();
      const awareness = new Awareness(doc);
      let provider: HocuspocusProvider | null = null;

      try {
        if (socket != null) {
          provider = new HocuspocusProvider({
            awareness,
            document: doc,
            name: documentId,
            token,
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
            token,
            url: collabUrl,
          });
        }
      } catch (cause) {
        if (provider !== null) {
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

    return () => {
      if (created !== null) {
        // provider.destroy() also tears down its awareness listeners; call
        // awareness.destroy() explicitly so the lifecycle is obvious and
        // complete even if that implementation detail changes. A shared
        // socket is only detached here; its owner destroys it.
        created.provider.destroy();
        created.awareness.destroy();
      }
    };
  }, [collabUrl, documentId, socket, token]);

  return {error, session};
}
