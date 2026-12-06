import {Database} from '@hocuspocus/extension-database';
import {Server, type Hocuspocus} from '@hocuspocus/server';

import {
  authenticateConnection,
  hasCapability,
  type AccessClaims,
  type Actor,
  type DocumentRole,
} from './auth.js';
import {getDocumentLocation, getDocumentState, updateDocumentState} from './db.js';
import {pool} from './db-pool.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {inScope} from './scope.js';
import {effectiveCapabilities} from './templates/policy.js';
import type {TemplateManifest} from './templates/types.js';
import {parseTemplateManifest} from './templates/validate.js';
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

/** The template a document is pinned to, resolved to its validated manifest. */
export type PinnedTemplate = {
  templateId: string;
  manifest: TemplateManifest;
};

/** Test seam: load the document's pinned template, or `null` if unavailable. */
export type PinnedTemplateLoader = (
  documentId: string,
) => Promise<PinnedTemplate | null>;

type PinnedTemplateRow = {
  template_id: string | null;
  template_version: string | null;
  manifest: unknown | null;
};

/**
 * Load the document's pinned template. A missing/unsupported/deprecated row
 * returns `null` so callers can fail closed; it never throws into a connection
 * handler.
 */
export async function loadPinnedTemplate(
  documentId: string,
): Promise<PinnedTemplate | null> {
  const result = await pool.query<PinnedTemplateRow>(
    `SELECT d.template_id, d.template_version, t.manifest
       FROM documents d
       LEFT JOIN templates t
         ON t.template_id = d.template_id
        AND t.version = d.template_version
      WHERE d.id = $1`,
    [documentId],
  );
  const row = result.rows[0];
  if (
    row === undefined ||
    row.template_id === null ||
    row.template_version === null ||
    row.manifest === null
  ) {
    return null;
  }
  try {
    return {
      manifest: parseTemplateManifest(row.manifest),
      templateId: row.template_id,
    };
  } catch {
    // An unsupported schema or malformed stored manifest is not a reason to
    // grant write access.
    return null;
  }
}

/**
 * Whether a collaboration connection may write.
 *
 * The base token role is the floor, so a base writer is immediately writable.
 * Otherwise a named grant with `write` in any declared section makes the
 * whole Yjs connection writable; truly per-section enforcement happens on the
 * REST routes and the approval digest. A missing/unsupported pinned template
 * fails closed to read-only instead of crashing the connection.
 */
export async function canEditAnySection(
  documentId: string,
  claims: AccessClaims,
  loadTemplate: PinnedTemplateLoader = loadPinnedTemplate,
): Promise<boolean> {
  if (hasCapability(claims.role, 'write')) {
    return true;
  }

  let pinned: PinnedTemplate | null;
  try {
    pinned = await loadTemplate(documentId);
  } catch {
    return false;
  }
  if (pinned === null) {
    return false;
  }

  for (const section of pinned.manifest.sections ?? []) {
    const capabilities = effectiveCapabilities({
      actorId: claims.actor.id,
      claims,
      createdBy: null,
      manifest: pinned.manifest,
      sectionKey: section.key,
      templateId: pinned.templateId,
    });
    if (capabilities.write) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies a collaboration connection, binds it to the room, and applies
 * read-only mode when the actor cannot edit anywhere. Exported so tests can
 * exercise the exact Hocuspocus authorization logic with a fake connection.
 */
export async function authorizeCollaborationConnection(
  documentName: string,
  token: string | undefined,
  connectionConfig: ConnectionReadOnlyConfig,
  locate: (id: string) => Promise<DocumentLocation | null> = getDocumentLocation,
  loadTemplate: PinnedTemplateLoader = loadPinnedTemplate,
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
  if (!(await canEditAnySection(documentName, claims, loadTemplate))) {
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
