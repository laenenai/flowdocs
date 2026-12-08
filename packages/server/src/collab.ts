import {Database} from '@hocuspocus/extension-database';
import {Client} from 'pg';
import {
  Server,
  type Hocuspocus,
  type ServerConfiguration,
} from '@hocuspocus/server';

import {
  assertClaimsAccess,
  authenticateConnection,
  hasCapability,
  type AccessClaims,
  type Actor,
  type DocumentRole,
} from './auth.js';
import {getDocumentLocation, getDocumentState} from './db.js';
import {isInternalOperationContext} from './auth-request.js';
export {internalOperationContext} from './auth-request.js';
import {pool} from './db-pool.js';
import {storeDocumentRevision} from './document-persistence.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {getInstanceState} from './instance.js';
import {setMetricsServerCounts} from './metrics.js';
import {
  buildRedisConfig,
  createRedisExtension,
  shouldRecordHistory,
} from './redis-extension.js';
import {authorizeCurrentTreeContent, TreeForbidden} from './tree/content-access.js';
import {brandTreeHook} from './tree/route-coverage.js';
import type {Capability} from './auth-types.js';
import {effectiveCapabilities} from './templates/policy.js';
import {assertDocumentTemplateManifest, type DocumentTemplateManifest} from './templates/types.js';
import {parseTemplateManifest} from './templates/validate.js';
import type {DocumentLocation} from './types.js';

const liveCollaborationServers = new Set<Hocuspocus>();
const TREE_MIGRATION_ROOM_CHANNEL = 'document_tree_migration_rooms';

function closeLocalTreeRooms(contentDocumentIds: readonly string[]): void {
  for (const server of liveCollaborationServers) {
    for (const documentId of new Set(contentDocumentIds)) {
      server.closeConnections(documentId);
    }
  }
}

async function listenForMigrationRoomFences(server: Hocuspocus): Promise<() => Promise<void>> {
  const client = new Client({connectionString: env.DATABASE_URL});
  await client.connect();
  await client.query(`LISTEN ${TREE_MIGRATION_ROOM_CHANNEL}`);
  client.on('notification', (message) => {
    if (message.channel !== TREE_MIGRATION_ROOM_CHANNEL) return;
    try {
      const payload = JSON.parse(message.payload ?? '') as {contentDocumentIds?: unknown};
      if (!Array.isArray(payload.contentDocumentIds) || payload.contentDocumentIds.length > 128 ||
        payload.contentDocumentIds.some((id) => typeof id !== 'string')) return;
      closeLocalTreeRooms(payload.contentDocumentIds);
    } catch {
      // A malformed wake-up is not authorization to keep serving. The DB gate
      // still denies reads/writes; conservative all-room closure is safest.
      for (const live of liveCollaborationServers) live.closeConnections();
    }
  });
  client.on('error', () => {
    // Lost fencing is itself a revocation event. Reauthorization requires a
    // fresh socket after operators restore the listener.
    for (const live of liveCollaborationServers) live.closeConnections();
  });
  liveCollaborationServers.add(server);
  return async () => {
    liveCollaborationServers.delete(server);
    await client.end().catch(() => undefined);
  };
}

/** Closes rooms on every collaboration instance before the selected map changes. */
export async function closeTreeRoomsForMigration(
  _treeId: string,
  contentDocumentIds: readonly string[],
): Promise<void> {
  closeLocalTreeRooms(contentDocumentIds);
  await pool.query('SELECT pg_notify($1, $2)', [
    TREE_MIGRATION_ROOM_CHANNEL,
    JSON.stringify({contentDocumentIds: [...new Set(contentDocumentIds)]}),
  ]);
}

export type CollaborationServer = {
  server: Server;
  hocuspocus: Hocuspocus;
  /** Original wiring retained for the actual-hook readiness inventory. */
  configuration: Partial<ServerConfiguration>;
};

export type CollaborationContext = {
  user: Actor;
  role: DocumentRole;
  /** Verified claims retained for load/update/store/disconnect revalidation. */
  access: AccessClaims;
};

/**
 * Admission gate for NEW collaboration connections. While any fence is
 * tripped — the Postgres health monitor, the Redis heartbeat (including
 * its fail-closed startup, before the first echo), or the drain state —
 * the instance must not host new rooms: a connection admitted while the
 * instance cannot persist or fan out would fork document state. Readiness
 * stops the INGRESS from routing here; the gate stops everything else
 * (a misconfigured ingress, a direct dial) at the WebSocket itself.
 */
export type CollaborationGate = {
  admit(): {ok: true} | {ok: false; reason: string};
};

export type ConnectionReadOnlyConfig = {
  readOnly: boolean;
};

/** The template a document is pinned to, resolved to its validated manifest. */
export type PinnedTemplate = {
  templateId: string;
  manifest: DocumentTemplateManifest;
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
      manifest: assertDocumentTemplateManifest(
        parseTemplateManifest(row.manifest),
      ),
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
  // Scope and tree authorization both consume the document's current address.
  assertClaimsAccess(claims, location, 'read');
  const treeAccess = await authorizeCurrentTreeContent({
    claims,
    documentId: documentName,
    location,
    capability: 'read',
  });

  // A tree section edit is an independent intersection. Document write or an
  // existing document-template grant can never override a section denial.
  let writable = await canEditAnySection(documentName, claims, loadTemplate);
  if (treeAccess !== null && writable) {
    try {
      await authorizeCurrentTreeContent({
        claims,
        documentId: documentName,
        location,
        capability: 'write',
        binding: treeAccess.treeClaims.binding,
      });
    } catch (error) {
      if (error instanceof TreeForbidden) {
        writable = false;
      } else {
        throw error;
      }
    }
  }
  if (!writable) connectionConfig.readOnly = true;

  return {user: claims.actor, role: claims.role, access: claims};
}

async function revalidateCollaborationContext(
  documentName: string,
  context: unknown,
  capability: Capability,
): Promise<void> {
  const access = context !== null && typeof context === 'object'
    ? (context as {access?: AccessClaims}).access
    : undefined;
  // Authenticated contexts always revalidate, even though their verified actor
  // may also be forwarded into trusted direct work. Only claim-free contexts
  // may use the explicit internal-operation marker.
  if (access === undefined && isInternalOperationContext(context)) return;
  if (access === undefined) throw new Error('Authentication required');
  const location = await getDocumentLocation(documentName);
  if (location === null) throw new Error('Document not found');
  assertClaimsAccess(access, location, capability);
  await authorizeCurrentTreeContent({
    claims: access,
    documentId: documentName,
    location,
    capability,
  });
}

/**
 * Builds the Hocuspocus server configuration: the multi-instance wiring of
 * Redis fan-out, Postgres persistence, and history. Exported so tests can
 * verify the wiring — the instance name, the extension order, and the
 * origin filter — without opening a socket.
 */
export function buildCollaborationServerConfiguration(
  history: HistoryRecorder,
  options: {gate?: CollaborationGate} = {},
): Partial<ServerConfiguration> {
  return {
    port: env.COLLAB_PORT,
    // The instance id names the server and the Redis extension identifier,
    // so a fan-out message is never mistaken for the instance's own edit.
    name: getInstanceState().id,
    quiet: true,
    debounce: 1000,
    maxDebounce: 5000,
    // Hocuspocus's built-in signal handler destroys the server and exits 0
    // immediately, which would pre-empt the drain delay. The graceful
    // shutdown sequence in index.ts owns SIGINT/SIGTERM exclusively.
    stopOnSignals: false,
    // Connection cap: at the limit the instance sheds new connections
    // instead of degrading the ones it already hosts (throwing from
    // onConnect is Hocuspocus's contract for rejecting a connection).
    async onConnect({instance}) {
      if (instance.getConnectionsCount() >= env.MAX_WS_CONNECTIONS) {
        throw new Error(
          `connection limit reached (${env.MAX_WS_CONNECTIONS})`,
        );
      }
    },
    // The fence gate: no new connection while Postgres is fenced, the
    // Redis subscription is unproven/tripped, or the instance drains.
    // The gate also covers the fail-closed startup window, so a socket
    // can never be admitted before the heartbeat's first echo and the
    // Postgres monitor's first successful probe — even though the
    // listener itself opens first.
    //
    // It refuses at the raw HTTP upgrade, NOT in onConnect: a thrown
    // onConnect hook surfaces to the client as permission-denied, which
    // the client treats as a permanent authentication failure and never
    // retries — the opposite of the fence contract. Answering the
    // upgrade with a plain 503 and destroying the socket keeps the
    // client in its own reconnect backoff until the gate re-admits.
    //
    // Never throw from this hook either: a rejected onUpgrade escapes
    // Hocuspocus's async `upgrade` listener as an unhandled rejection
    // (process crash). Returning is safe — the destroyed socket makes
    // the subsequent crossws/ws handshake short-circuit on its
    // readable/writable check, so nothing is written to it.
    async onUpgrade({socket}) {
      const admission = options.gate?.admit();
      if (admission !== undefined && !admission.ok) {
        console.error(
          `collaboration gate: refusing a new connection — ${admission.reason}`,
        );
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    },
    onAuthenticate: brandTreeHook(
      'hocuspocus:authenticate',
      'read',
      async ({documentName, token, connectionConfig, context}) => {
        if (isInternalOperationContext(context)) return context as CollaborationContext;
        return authorizeCollaborationConnection(documentName, token, connectionConfig);
      },
      (_payload, authorization) => authorization,
    ),
    onLoadDocument: brandTreeHook(
      'hocuspocus:load',
      'read',
      async ({documentName, context}) => {
        await revalidateCollaborationContext(documentName, context, 'read');
      },
      () => undefined,
    ),
    onStoreDocument: brandTreeHook(
      'hocuspocus:store',
      'write',
      async ({documentName, lastContext}) => {
        await revalidateCollaborationContext(documentName, lastContext, 'write');
      },
      () => undefined,
    ),
    onDisconnect: brandTreeHook(
      'hocuspocus:disconnect',
      'read',
      async ({documentName, context}) => {
        await revalidateCollaborationContext(documentName, context, 'read');
      },
      () => undefined,
    ),
    onChange: brandTreeHook(
      'hocuspocus:update',
      'write',
      async (payload) => {
        await revalidateCollaborationContext(payload.documentName, payload.context, 'write');
      },
      (payload) => {
        // A redis-origin update was applied from a peer instance's publish.
        if (!shouldRecordHistory(payload.transactionOrigin)) return;
        history.record(payload);
      },
    ),
    extensions: [
      // Before the Database extension: the Redis hook chain must wrap the
      // store, publishing local edits to every other instance. Its Redis
      // Redlock is disabled (lockTimeout: 0) — Postgres decides what stores.
      createRedisExtension(buildRedisConfig(env)),
      new Database({
        fetch: brandTreeHook(
          'hocuspocus:read',
          'read',
          async ({documentName, context}) => {
            await revalidateCollaborationContext(documentName, context, 'read');
          },
          ({documentName}) => getDocumentState(documentName),
        ),
        // The debounced store delegates to the transactional revision
        // store: it takes the Postgres document lock, skips a stale state,
        // and merges a concurrent remote edit instead of overwriting it.
        store: brandTreeHook(
          'hocuspocus:store',
          'write',
          async ({documentName, lastContext}) => {
            await revalidateCollaborationContext(documentName, lastContext, 'write');
          },
          async ({documentName, state}) => {
            await storeDocumentRevision({
              documentId: documentName,
              state,
              instanceId: getInstanceState().id,
            });
          },
        ),
      }),
    ],
  };
}

export async function startCollaborationServer(
  history: HistoryRecorder,
  options: {gate?: CollaborationGate} = {},
): Promise<CollaborationServer> {
  const configuration = buildCollaborationServerConfiguration(history, options);
  const server = new Server(configuration);

  const hocuspocus = await server.listen(env.COLLAB_PORT);
  const stopMigrationFence = await listenForMigrationRoomFences(hocuspocus);
  const destroy = server.destroy.bind(server);
  server.destroy = async () => {
    await stopMigrationFence();
    await destroy();
  };
  // The metrics gauges read the live connection/room counts straight from
  // the server at scrape time, so they can never drift from its own
  // bookkeeping.
  setMetricsServerCounts(hocuspocus);
  return {server, hocuspocus, configuration};
}
