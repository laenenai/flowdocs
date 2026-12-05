import {Database} from '@hocuspocus/extension-database';
import {Server, type Hocuspocus} from '@hocuspocus/server';

import {
  authenticateConnection,
  hasCapability,
  type Actor,
  type DocumentRole,
} from './auth.js';
import {getDocumentLocation, getDocumentState, updateDocumentState} from './db.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {inScope} from './scope.js';
import type {DocumentLocation} from './types.js';

export type CollaborationServer = {
  server: Server;
  hocuspocus: Hocuspocus;
};

export type CollaborationContext = {
  user: Actor;
  role: DocumentRole;
};

export type ConnectionReadOnlyConfig = {
  readOnly: boolean;
};

/**
 * Verifies a collaboration connection, binds it to the room, and applies
 * read-only mode for roles without write capability. Exported so tests can
 * exercise the exact Hocuspocus authorization logic with a fake connection.
 */
export async function authorizeCollaborationConnection(
  documentName: string,
  token: string | undefined,
  connectionConfig: ConnectionReadOnlyConfig,
  locate: (id: string) => Promise<DocumentLocation | null> = getDocumentLocation,
): Promise<CollaborationContext> {
  // Verify the signature and any `doc` binding before touching the room.
  const claims = await authenticateConnection(documentName, token);
  const location = await locate(documentName);
  if (location === null) {
    throw new Error('Document not found');
  }
  // Scope tokens are checked against the document's *current* address, so a
  // move that leaves the token's prefix stops authorizing new connections.
  if (
    claims.wildcard !== true &&
    !inScope(claims, {
      bucket: location.bucket,
      id: location.id,
      key: location.key,
    })
  ) {
    throw new Error('Document not found');
  }

  // Hocuspocus rejects document updates from read-only connections. The
  // history hook still sees the verified actor from the returned context.
  if (!hasCapability(claims.role, 'write')) {
    connectionConfig.readOnly = true;
  }

  return {user: claims.actor, role: claims.role};
}

export async function startCollaborationServer(
  history: HistoryRecorder,
): Promise<CollaborationServer> {
  const server = new Server({
    port: env.COLLAB_PORT,
    quiet: true,
    debounce: 1000,
    maxDebounce: 5000,
    async onAuthenticate({documentName, token, connectionConfig}) {
      return authorizeCollaborationConnection(
        documentName,
        token,
        connectionConfig,
      );
    },
    async onChange(payload) {
      history.record(payload);
    },
    extensions: [
      new Database({
        fetch: ({documentName}) => getDocumentState(documentName),
        store: ({documentName, state}) =>
          updateDocumentState(documentName, state),
      }),
    ],
  });

  const hocuspocus = await server.listen(env.COLLAB_PORT);
  return {server, hocuspocus};
}
