import {Database} from '@hocuspocus/extension-database';
import {Server, type Hocuspocus} from '@hocuspocus/server';

import {
  authenticateConnection,
  hasCapability,
  type Actor,
  type DocumentRole,
} from './auth.js';
import {documentExists, getDocumentState, updateDocumentState} from './db.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';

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
  exists: (id: string) => Promise<boolean> = documentExists,
): Promise<CollaborationContext> {
  // Verify the signature and document binding before touching the room.
  const claims = await authenticateConnection(documentName, token);
  if (!(await exists(documentName))) {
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
