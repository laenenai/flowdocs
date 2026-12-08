import {Database} from '@hocuspocus/extension-database';
import {randomUUID} from 'node:crypto';

import {Client} from 'pg';
import * as Y from 'yjs';
import {
  Server,
  type Hocuspocus,
  type onChangePayload,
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
import {storeDocumentRevision, type StoreRevisionInput} from './document-persistence.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {getInstanceState} from './instance.js';
import {setMetricsServerCounts} from './metrics.js';
import {
  buildRedisConfig,
  createRedisExtension,
  shouldRecordHistory,
} from './redis-extension.js';
import {fenceCollaborationConnections} from './redis-health.js';
import {authorizeCurrentTreeContent, TreeForbidden} from './tree/content-access.js';
import {brandTreeHook} from './tree/route-coverage.js';
import {
  assertResultingDocumentWithinLimit,
  assertYjsUpdateWithinLimit,
  COLLABORATION_LIMITS,
  extractYjsUpdateFromMessage,
  stageAndMeasureIsolatedUpdate,
} from './tree/collaboration-limits.js';
import {
  createTreeRoomInvalidator,
  registerTreeRoomInvalidator,
  type TreeRoomInvalidator,
} from './tree/connection-invalidator.js';
import {listTreeContentDocumentIds, loadTreeEventHead} from './tree/tree-db.js';
import type {Capability} from './auth-types.js';
import {effectiveCapabilities} from './templates/policy.js';
import {assertDocumentTemplateManifest, type DocumentTemplateManifest} from './templates/types.js';
import {parseTemplateManifest} from './templates/validate.js';
import {HttpError, type DocumentLocation} from './types.js';

const liveCollaborationServers = new Set<Hocuspocus>();
const historyAdmissionFences = new Map<string, {
  context: unknown;
  treeRooms?: TreeRoomInvalidator;
}>();
const TREE_MIGRATION_ROOM_CHANNEL = 'document_tree_migration_rooms';

function closeCollaborationRoom(server: Hocuspocus, documentId: string): void {
  const room = server.documents.get(documentId);
  if (room?.connections instanceof Map) {
    fenceCollaborationConnections({
      documents: new Map([[documentId, room]]),
    }, 1013, 'Tree generation or authorization changed');
    return;
  }
  // Minimal test doubles and an already unloaded room still need the normal
  // Hocuspocus cleanup; no live raw room exists to close in that case.
  server.closeConnections(documentId);
}

function closeLocalTreeRooms(contentDocumentIds: readonly string[]): void {
  for (const server of liveCollaborationServers) {
    for (const documentId of new Set(contentDocumentIds)) {
      closeCollaborationRoom(server, documentId);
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
  treeRooms: TreeRoomInvalidator;
};

export type CollaborationContext = {
  user: Actor;
  role: DocumentRole;
  /** Verified claims retained for load/update/store/disconnect revalidation. */
  access: AccessClaims;
  /** Fresh per-provider identity and immutable per-admission hard deadline. */
  connectionId: string;
  admittedAt: number;
  connectionDeadline: number;
  /** Empty for ordinary documents; tree content records its admission head. */
  treeId: string;
  treeEventSeq: number;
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

type CollaborationOptions = {
  gate?: CollaborationGate;
  treeRooms?: TreeRoomInvalidator;
  /** Shared with the production invalidator for exact per-socket expiry. */
  connectionClosers?: Map<string, () => void>;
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
  runtime: {connectionId?: string; treeRooms?: TreeRoomInvalidator; now?: () => number} = {},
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

  const admittedAt = runtime.now?.() ?? Date.now();
  const connectionDeadline = Math.min(
    claims.expiresAt ?? admittedAt + 15 * 60 * 1_000,
    admittedAt + 15 * 60 * 1_000,
  );
  const connectionId = runtime.connectionId ?? randomUUID();
  runtime.treeRooms?.trackAdmission({
    treeId: treeAccess?.treeId ?? '',
    documentId: documentName,
    connectionId,
    expiresAt: connectionDeadline,
    eventSeq: treeAccess?.eventSeq ?? 0,
  });
  return {
    user: claims.actor,
    role: claims.role,
    access: claims,
    connectionId,
    admittedAt,
    connectionDeadline,
    treeId: treeAccess?.treeId ?? '',
    treeEventSeq: treeAccess?.eventSeq ?? 0,
  };
}

async function revalidateCollaborationContext(
  documentName: string,
  context: unknown,
  capability: Capability,
  treeRooms?: TreeRoomInvalidator,
): Promise<void> {
  const details = context !== null && typeof context === 'object'
    ? context as {access?: AccessClaims; connectionId?: string; treeId?: string; treeEventSeq?: number}
    : {};
  const access = details.access;
  // Authenticated contexts always revalidate, even though their verified actor
  // may also be forwarded into trusted direct work. Only claim-free contexts
  // may use the explicit internal-operation marker.
  if (access === undefined && isInternalOperationContext(context)) return;
  if (access === undefined) throw new Error('Authentication required');
  if (treeRooms !== undefined) {
    if (details.connectionId === undefined) throw new Error('Collaboration connection admission required');
    treeRooms.assertUpdateAllowed(details.connectionId);
  }
  const location = await getDocumentLocation(documentName);
  if (location === null) throw new Error('Document not found');
  assertClaimsAccess(access, location, capability);
  const treeAccess = await authorizeCurrentTreeContent({
    claims: access,
    documentId: documentName,
    location,
    capability,
  });
  if (
    treeRooms !== undefined &&
    ((treeAccess?.treeId ?? '') !== (details.treeId ?? '') ||
      (treeAccess?.eventSeq ?? 0) !== (details.treeEventSeq ?? 0))
  ) {
    throw new HttpError(
      409,
      'The tree generation changed; reconnect required',
      'TreeGenerationChanged',
    );
  }
}

/** Retains the latest coalesced update's authorization for its delayed history write. */
export function recordCollaborationHistory(
  history: Pick<HistoryRecorder, 'record'>,
  payload: onChangePayload,
  treeRooms?: TreeRoomInvalidator,
): void {
  const entry = {context: payload.context as unknown, ...(treeRooms === undefined ? {} : {treeRooms})};
  historyAdmissionFences.set(payload.documentName, entry);
  try {
    history.record(payload);
  } catch (error) {
    if (historyAdmissionFences.get(payload.documentName) === entry) {
      historyAdmissionFences.delete(payload.documentName);
    }
    throw error;
  }
}

/** Production HistoryRecorder store seam: no delayed history write may bypass revalidation. */
export async function storeCollaborationHistoryRevision(input: StoreRevisionInput) {
  const entry = historyAdmissionFences.get(input.documentId);
  try {
    return await storeDocumentRevision({
      ...input,
      beforeCommit: async () => {
        await input.beforeCommit?.();
        if (entry !== undefined) {
          await revalidateCollaborationContext(
            input.documentId,
            entry.context,
            'write',
            entry.treeRooms,
          );
        }
      },
    });
  } finally {
    // A second coalesced flush owns its own entry; never clear a newer one.
    if (historyAdmissionFences.get(input.documentId) === entry) {
      historyAdmissionFences.delete(input.documentId);
    }
  }
}

function assertCurrentDocumentSize(document: unknown): void {
  if (document instanceof Y.Doc) {
    assertResultingDocumentWithinLimit(Y.encodeStateAsUpdate(document).byteLength);
  }
}

/**
 * Builds the Hocuspocus server configuration: the multi-instance wiring of
 * Redis fan-out, Postgres persistence, and history. Exported so tests can
 * verify the wiring — the instance name, the extension order, and the
 * origin filter — without opening a socket.
 */
export function buildCollaborationServerConfiguration(
  history: HistoryRecorder,
  options: CollaborationOptions = {},
): Partial<ServerConfiguration> {
  const connectionClosers = options.connectionClosers ?? new Map<string, () => void>();
  const roomTurns = new Map<string, Promise<void>>();
  const releaseRooms = new WeakMap<Uint8Array, () => void>();

  async function acquireRoom(documentName: string): Promise<() => void> {
    const previous = roomTurns.get(documentName) ?? Promise.resolve();
    let release = () => {};
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => turn);
    roomTurns.set(documentName, tail);
    await previous;
    return () => {
      release();
      if (roomTurns.get(documentName) === tail) roomTurns.delete(documentName);
    };
  }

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
    // Bound the socket's own allocation before authentication/decoding. The
    // additional 64 KiB covers only the bounded protocol/address envelope;
    // the inner Yjs update itself is independently capped at 256 KiB.
    websocketOptions: {
      maxPayload: COLLABORATION_LIMITS.yjsUpdateBytes + 64 * 1024,
    },
    maxUnauthenticatedQueueSize: COLLABORATION_LIMITS.yjsUpdateBytes + 64 * 1024,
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
      const dependencyAdmission = options.gate?.admit();
      const admission = dependencyAdmission !== undefined && !dependencyAdmission.ok
        ? dependencyAdmission
        : options.treeRooms?.admissionAllowed() === false
          ? {ok: false as const, reason: 'tree room reconciliation is required'}
          : {ok: true as const};
      if (!admission.ok) {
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
      async ({documentName, token, connectionConfig, context, socketId}) => {
        if (isInternalOperationContext(context)) return context as CollaborationContext;
        return authorizeCollaborationConnection(
          documentName,
          token,
          connectionConfig,
          getDocumentLocation,
          loadPinnedTemplate,
          {connectionId: socketId, treeRooms: options.treeRooms},
        );
      },
      (_payload, authorization) => authorization,
    ),
    connected: async (payload) => {
      if (isInternalOperationContext(payload.context)) return;
      const details = payload.context as Partial<CollaborationContext>;
      if (details.connectionId === undefined) return;
      const connectionId = details.connectionId;
      options.treeRooms?.assertUpdateAllowed(connectionId);
      connectionClosers.set(connectionId, () => {
        payload.connection.close({code: 1013, reason: 'Collaboration admission expired'});
        payload.connection.webSocket.close(1013, 'Collaboration admission expired');
        connectionClosers.delete(connectionId);
      });
    },
    onTokenSync: async ({documentName, token, connectionConfig, socketId, connection}) => {
      const previous = connection.context as Partial<CollaborationContext>;
      const admittedAt = previous.admittedAt;
      if (previous.connectionId !== undefined) options.treeRooms?.releaseConnection(previous.connectionId);
      return authorizeCollaborationConnection(
        documentName,
        token,
        connectionConfig,
        getDocumentLocation,
        loadPinnedTemplate,
        {
          connectionId: socketId,
          treeRooms: options.treeRooms,
          // Token refresh may shorten the verified exp, but the same socket
          // never receives another fifteen-minute admission window.
          ...(admittedAt === undefined ? {} : {now: () => admittedAt}),
        },
      );
    },
    beforeHandleMessage: async (payload) => {
      const received = extractYjsUpdateFromMessage(payload.update);
      if (received === null) return;
      await revalidateCollaborationContext(
        payload.documentName,
        payload.context,
        received.kind === 'update' ? 'write' : 'read',
        options.treeRooms,
      );
      if (received.kind !== 'update') return;
      const release = await acquireRoom(payload.documentName);
      try {
        const committedState = Y.encodeStateAsUpdate(payload.document);
        await stageAndMeasureIsolatedUpdate({committedState, update: received.update});
        // A notification can arrive while staged work awaited. The in-memory
        // generation check runs again immediately before Hocuspocus can apply,
        // project, fan out, revise, or schedule a store on the shared document.
        if (!isInternalOperationContext(payload.context)) {
          const details = payload.context as Partial<CollaborationContext>;
          if (details.connectionId === undefined) throw new Error('Collaboration connection admission required');
          options.treeRooms?.assertUpdateAllowed(details.connectionId);
        }
        releaseRooms.set(payload.update, release);
      } catch (error) {
        release();
        throw error;
      }
    },
    afterHandleMessage: async (payload) => {
      const release = releaseRooms.get(payload.update);
      if (release !== undefined) {
        releaseRooms.delete(payload.update);
        release();
      }
    },
    onLoadDocument: brandTreeHook(
      'hocuspocus:load',
      'read',
      async ({documentName, context}) => {
        await revalidateCollaborationContext(documentName, context, 'read', options.treeRooms);
      },
      () => undefined,
    ),
    onStoreDocument: brandTreeHook(
      'hocuspocus:store',
      'write',
      async ({documentName, lastContext}) => {
        await revalidateCollaborationContext(documentName, lastContext, 'write', options.treeRooms);
      },
      () => undefined,
    ),
    onDisconnect: brandTreeHook(
      'hocuspocus:disconnect',
      'read',
      async ({documentName, context}) => {
        try {
          await revalidateCollaborationContext(documentName, context, 'read', options.treeRooms);
        } catch (error) {
          const access = context !== null && typeof context === 'object'
            ? (context as {access?: AccessClaims}).access
            : undefined;
          // Production revocation/expiry is already a close decision. Never
          // turn that cleanup into an unhandled rejection that kills the
          // process; missing claims still deny. Legacy hook-only
          // configurations retain their probe and migration error contracts.
          if (options.treeRooms === undefined || (access === undefined && !isInternalOperationContext(context))) throw error;
        } finally {
          const details = context as Partial<CollaborationContext> | null;
          if (details?.connectionId !== undefined) {
            connectionClosers.delete(details.connectionId);
            options.treeRooms?.releaseConnection(details.connectionId);
          }
        }
      },
      () => undefined,
    ),
    onChange: brandTreeHook(
      'hocuspocus:update',
      'write',
      async (payload) => {
        try {
          const claims = payload.context as {access?: AccessClaims} | undefined;
          if (shouldRecordHistory(payload.transactionOrigin) || claims?.access !== undefined) {
            await revalidateCollaborationContext(payload.documentName, payload.context, 'write', options.treeRooms);
          }
          if (payload.update === undefined) {
            // Readiness and legacy authorization probes may assert the update
            // hook without a wire body. Actual remote/client payloads always
            // include bytes and reach the independent measurement path below.
            if (isInternalOperationContext(payload.context) || !shouldRecordHistory(payload.transactionOrigin)) return true;
            throw new Error('Yjs update bytes required');
          }
          assertYjsUpdateWithinLimit(payload.update.byteLength);
          // Remote Yjs application does not pass through the client pre-hook;
          // this is the last synchronous fence before its broadcast/store.
          assertCurrentDocumentSize(payload.document);
          return true;
        } catch (error) {
          const details = payload.context as {access?: AccessClaims} | undefined;
          if (options.treeRooms === undefined || (shouldRecordHistory(payload.transactionOrigin) && details?.access === undefined)) throw error;
          // Hocuspocus invokes onChange without awaiting it. A late revoked
          // update or oversized remote merge must close, never reject into an
          // unhandled promise that takes down every otherwise valid room.
          if (payload.instance !== undefined) closeCollaborationRoom(payload.instance, payload.documentName);
          payload.instance?.documents.delete(payload.documentName);
          return false;
        }
      },
      (payload, admitted) => {
        // A redis-origin update was applied from a peer instance's publish.
        if (!admitted || !shouldRecordHistory(payload.transactionOrigin)) return;
        recordCollaborationHistory(history, payload, options.treeRooms);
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
            await revalidateCollaborationContext(documentName, context, 'read', options.treeRooms);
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
            await revalidateCollaborationContext(documentName, lastContext, 'write', options.treeRooms);
          },
          async ({documentName, state, lastContext}) => {
            await storeDocumentRevision({
              documentId: documentName,
              state,
              instanceId: getInstanceState().id,
              beforeCommit: () => revalidateCollaborationContext(
                documentName,
                lastContext,
                'write',
                options.treeRooms,
              ),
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
  const connectionClosers = new Map<string, () => void>();
  let hocuspocus: Hocuspocus | null = null;
  const treeRooms = createTreeRoomInvalidator({
    closeConnections: (documentId) => {
      if (hocuspocus !== null) closeCollaborationRoom(hocuspocus, documentId);
    },
    closeConnection: (connectionId) => connectionClosers.get(connectionId)?.(),
    listTreeContentDocumentIds,
    loadTreeEventHead: (treeId) => loadTreeEventHead([treeId]),
    now: Date.now,
    reconciliationMs: 30_000,
  });
  const configuration = buildCollaborationServerConfiguration(history, {
    ...options,
    treeRooms,
    connectionClosers,
  });
  const server = new Server(configuration);

  hocuspocus = await server.listen(env.COLLAB_PORT);
  const live = hocuspocus;
  const unregisterTreeRooms = registerTreeRoomInvalidator(treeRooms);
  const stopMigrationFence = await listenForMigrationRoomFences(live);
  const destroy = server.destroy.bind(server);
  server.destroy = async () => {
    unregisterTreeRooms();
    treeRooms.close();
    connectionClosers.clear();
    await stopMigrationFence();
    await destroy();
  };
  // The metrics gauges read the live connection/room counts straight from
  // the server at scrape time, so they can never drift from its own
  // bookkeeping.
  setMetricsServerCounts(live);
  return {server, hocuspocus: live, configuration, treeRooms};
}
