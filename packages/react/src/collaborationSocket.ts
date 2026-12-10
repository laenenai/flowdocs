import {HocuspocusProviderWebsocket} from '@hocuspocus/provider';
import {useEffect, useState} from 'react';

export type CollaborationSocket = HocuspocusProviderWebsocket;

/**
 * Creates the one shared Hocuspocus websocket for a page of editors.
 *
 * The socket is created with `autoConnect: false` and `connect()` is scheduled
 * on a zero-delay timer: the state update exposes the socket to children,
 * whose session effects attach their providers during that commit, before
 * any timer can fire. Opening the socket only after every provider attached
 * keeps the first authentication message of each provider from being dropped
 * by a pre-connected socket.
 *
 * The hook owns the socket's lifecycle: unmounting (or changing `url`)
 * clears the pending connect and destroys the socket, while attached
 * providers only ever detach. An empty `url` creates nothing and returns
 * `null`, so a page without a configured collaboration URL stays inert.
 * Render the page's editors once the hook returns a non-null socket.
 */
export function useCollaborationSocket(
  url: string,
): CollaborationSocket | null {
  const [socket, setSocket] = useState<CollaborationSocket | null>(null);

  useEffect(() => {
    if (url === '') {
      setSocket(null);
      return undefined;
    }

    const created = new HocuspocusProviderWebsocket({
      autoConnect: false,
      url,
    });
    // Child providers attach in the commit that receives the socket, so the
    // connect must stay behind a timer rather than run in this effect.
    const connectTimer = setTimeout(() => {
      void created.connect();
    }, 0);
    setSocket(created);

    return () => {
      clearTimeout(connectTimer);
      created.destroy();
    };
  }, [url]);

  return socket;
}
