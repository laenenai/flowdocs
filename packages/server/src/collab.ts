import {Database} from '@hocuspocus/extension-database';
import {randomUUID} from 'node:crypto';

import {Client} from 'pg';
import * as Y from 'yjs';
import {
  IncomingMessage,
  Server,
  type beforeHandleMessagePayload,
  type Hocuspocus,
  type onChangePayload,
  type onStatelessPayload,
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
import {sharedRateLimiter, type SharedRateLimiter} from './distributed-rate-limit.js';
import {operationalError} from './observability.js';
import type {HistoryRecorder} from './history.js';
import {getInstanceState} from './instance.js';
import {setMetricsServerCounts} from './metrics.js';
import {replacePlannedTextEdits, type PlannedTextEdit} from './markdown.js';
import {
  buildRedisConfig,
  createRedisExtension,
  shouldRecordHistory,
} from './redis-extension.js';
import {fenceCollaborationConnections} from './redis-health.js';
import {authorizeCurrentTreeContent, TreeForbidden} from './tree/content-access.js';
import {brandTreeHook} from './tree/route-coverage.js';
import {
  assertReplacementTextsWithinLimit,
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
 * Close reason attached when a refreshed token is rejected by `onTokenSync`.
 * Hocuspocus drops the code from the hook error when it closes the document
 * connection, so the client matches on this reason (with close code 1000).
 * The literal is duplicated in `packages/react/src/tokenSyncClose.ts`; keep the
 * two in step.
 */
export const TOKEN_SYNC_UNAUTHORIZED_REASON = 'token-sync-unauthorized';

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
  /** Production room lookup for stateless replacement mutations. */
  getInstance?: () => Hocuspocus;
  /** Production uses Redis; tests can provide two independently configured instances. */
  rateLimiter?: SharedRateLimiter;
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

type ReplacementOperation = {
  operationId: string;
  edits: PlannedTextEdit[];
};

function replacementOperation(payload: string): ReplacementOperation | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    // Stateless is a shared extension point; other protocols are opaque.
    return null;
  }
  if (value === null || typeof value !== 'object') return null;
  const candidate = value as {type?: unknown; operationId?: unknown; edits?: unknown};
  if (candidate.type !== 'flowdoc.replace-all') return null;
  if (
    typeof candidate.operationId !== 'string' || candidate.operationId.length === 0 ||
    candidate.operationId.length > 128 || !Array.isArray(candidate.edits) ||
    candidate.edits.length === 0 || candidate.edits.length > 2_000
  ) {
    throw new HttpError(400, 'Invalid replacement payload', 'ReplacePayloadInvalid');
  }
  const edits = candidate.edits.map((raw): PlannedTextEdit => {
    if (raw === null || typeof raw !== 'object') {
      throw new HttpError(400, 'Invalid replacement target', 'ReplacePayloadInvalid');
    }
    const edit = raw as Record<string, unknown>;
    if (
      typeof edit.nodeKey !== 'string' ||
      typeof edit.blockId !== 'string' || edit.blockId.length === 0 || edit.blockId.length > 128 ||
      !Number.isSafeInteger(edit.textIndex) || (edit.textIndex as number) < 0 ||
      !Number.isSafeInteger(edit.start) || (edit.start as number) < 0 ||
      !Number.isSafeInteger(edit.end) || (edit.end as number) < (edit.start as number) ||
      typeof edit.expected !== 'string' || typeof edit.replacement !== 'string'
    ) {
      throw new HttpError(400, 'Invalid replacement target', 'ReplacePayloadInvalid');
    }
    return {
      blockId: edit.blockId,
      textIndex: edit.textIndex as number,
      start: edit.start as number,
      end: edit.end as number,
      expected: edit.expected,
      replacement: edit.replacement,
    };
  });
  return {operationId: candidate.operationId, edits};
}

async function authorizeStatelessReplacement(
  payload: onStatelessPayload,
  options: CollaborationOptions,
): Promise<void> {
  const context = payload.connection?.context as unknown;
  // The stateless extension is a shared transport surface. Require an
  // authenticated connection before using any protocol-specific payload; the
  // internal-operation marker is the only claim-free exemption.
  if (context === undefined || context === null) throw new Error('Authentication required');
  if (!isInternalOperationContext(context)) {
    await revalidateCollaborationContext(payload.documentName, context, 'write', options.treeRooms);
  }
}

async function handleStatelessReplacement(
  payload: onStatelessPayload,
  options: CollaborationOptions,
): Promise<void> {
  let operationId: string | undefined;
  try {
    // Parsing stays inside the guarded path so a malformed replacement still
    // receives the structured `flowdoc.replace-all.result` error response.
    const operation = replacementOperation(payload.payload as string);
    if (operation === null) return;
    operationId = operation.operationId;
    const context = payload.connection.context as CollaborationContext;
    const allowed = await (options.rateLimiter ?? sharedRateLimiter()).take({
      bucket: 'replace-all',principal: context.user.id,documentId: payload.documentName,limit: 5,
    });
    if (!allowed) throw new HttpError(429,'Replace All rate limit exceeded','TooManyRequests');
    // This is the authoritative aggregate measurement. JSON hints such as
    // estimatedBytes are not part of the operation model and cannot bypass it.
    assertReplacementTextsWithinLimit(operation.edits.map((edit) => edit.replacement));
    const result = await replacePlannedTextEdits(
      options.getInstance?.()!,
      payload.documentName,
      operation.edits,
      context.user,
    );
    payload.connection.sendStateless(JSON.stringify({
      type: 'flowdoc.replace-all.result', operationId, ok: true, ...result,
    }));
  } catch (error) {
    const bounded = error instanceof HttpError;
    payload.connection.sendStateless(JSON.stringify({
      type: 'flowdoc.replace-all.result',
      ...(operationId === undefined ? {} : {operationId}),
      ok: false,
      status: bounded ? error.status : 500,
      code: bounded ? error.code : 'CollaborationMutationFailed',
      message: bounded ? error.message.slice(0, 256) : 'Replacement failed',
    }));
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

  const redisExtension = createRedisExtension(buildRedisConfig(env));
  const incoming = redisExtension as unknown as {
    handleIncomingMessage?: (channel: Buffer, data: Buffer) => Promise<void>;
    sub?: {
      off(event: 'messageBuffer', listener: (channel: Buffer, data: Buffer) => Promise<void>): unknown;
      on(event: 'messageBuffer', listener: (channel: Buffer, data: Buffer) => Promise<void>): unknown;
    };
    documents?: Map<string, Y.Doc>;
    instance?: Hocuspocus;
  };
  const receiveRemote = incoming.handleIncomingMessage;
  if (receiveRemote !== undefined) {
    const documentFor = (documentName: string): Y.Doc | undefined =>
      incoming.documents?.get(documentName) ?? incoming.instance?.documents.get(documentName);
    const guardedIncoming = async (channel: Buffer, data: Buffer): Promise<void> => {
      let documentName: string;
      let received: ReturnType<typeof extractYjsUpdateFromMessage>;
      try {
        const identifierLength = data[0] ?? 0;
        const rawMessage = data.subarray(identifierLength + 1);
        documentName = new IncomingMessage(rawMessage).readVarString();
        received = extractYjsUpdateFromMessage(rawMessage, false);
      } catch {
        operationalError('CollaborationMessageRejected','hocuspocus:update');
        return;
      }
      if (received === null || received.kind === 'state-vector' || documentFor(documentName) === undefined) {
        await receiveRemote(channel, data);
        return;
      }

      const release = await acquireRoom(documentName);
      try {
        const document = documentFor(documentName);
        // The room may have unloaded while this message waited for a local
        // candidate. There is then no shared document for the stock receiver
        // to mutate either, so the wake-up can be ignored safely.
        if (document === undefined) return;
        await stageAndMeasureIsolatedUpdate({
          committedState: Y.encodeStateAsUpdate(document),
          update: received.update,
          enforceUpdateLimit: received.kind === 'update',
        });
        // Only an admitted isolated candidate reaches the extension's real
        // MessageReceiver. The same per-room turn excludes local candidates
        // until staged application, broadcast and hook dispatch have finished.
        await receiveRemote(channel, data);
      } catch {
        // Rejecting this wake-up must not mutate, close or persist the valid
        // local room. A peer can retry after resynchronizing its base state.
        operationalError('CollaborationUpdateRejected','hocuspocus:update');
      } finally {
        release();
      }
    };
    incoming.handleIncomingMessage = guardedIncoming;
    // The stock extension captures its receiver in the constructor. Replacing
    // the property alone leaves the subscribed, unguarded callback reachable.
    incoming.sub?.off('messageBuffer', receiveRemote);
    incoming.sub?.on('messageBuffer', guardedIncoming);
  }

  return {
    port: env.COLLAB_PORT,
    address: env.COLLAB_BIND_HOST,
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
      if (env.AUTH_MODE === 'dev' && !env.ALLOW_UNSAFE_PUBLIC_DEV_AUTH) {
        const peer = socket.remoteAddress ?? '';
        // A real TCP peer is always present. Bare configuration probes may
        // omit it; their admission gate assertion remains authoritative.
        if (peer !== '' && !(peer === '::1' || peer.startsWith('127.') || peer.startsWith('::ffff:127.'))) {
          // A public/proxy peer is never promoted into dev trust by headers.
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      const dependencyAdmission = options.gate?.admit();
      const admission = dependencyAdmission !== undefined && !dependencyAdmission.ok
        ? dependencyAdmission
        : options.treeRooms?.admissionAllowed() === false
          ? {ok: false as const, reason: 'tree room reconciliation is required'}
          : {ok: true as const};
      if (!admission.ok) {
        operationalError('RateLimited','hocuspocus:authenticate');
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
    },
    onStateless: brandTreeHook(
      'hocuspocus:stateless',
      'write',
      (payload: onStatelessPayload) => authorizeStatelessReplacement(payload, options),
      (payload: onStatelessPayload) => handleStatelessReplacement(payload, options),
    ),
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
    onTokenSync: brandTreeHook(
      'hocuspocus:token-sync',
      'read',
      async ({documentName, token, connectionConfig, socketId, connection}) => {
        const previous = connection?.context as Partial<CollaborationContext> | null | undefined;
        if (isInternalOperationContext(previous)) return previous as CollaborationContext;
        if (previous === undefined || previous === null) throw new Error('Authentication required');
        const admittedAt = previous.admittedAt;
        // A refreshed token may carry write where the previous one did not, so
        // clear an earlier read-only verdict and let authorization re-derive it.
        connectionConfig.readOnly = false;
        try {
          if (previous.connectionId !== undefined) options.treeRooms?.releaseConnection(previous.connectionId);
          const context = await authorizeCollaborationConnection(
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
          connection.readOnly = connectionConfig.readOnly;
          connection.context = context;
          return context;
        } catch {
          // Fail closed: a rejected refresh must not leave a connection that
          // was previously read-only able to write. Hocuspocus closes the
          // document connection with this reason, which the client treats as
          // an auth failure and recovers from with its bounded refresh loop.
          connectionConfig.readOnly = true;
          connection.readOnly = true;
          throw Object.assign(new Error(TOKEN_SYNC_UNAUTHORIZED_REASON), {
            code: 4401,
            reason: TOKEN_SYNC_UNAUTHORIZED_REASON,
          });
        }
      },
      (_payload, authorization) => authorization,
    ),
    beforeHandleMessage: brandTreeHook(
      'hocuspocus:before-handle-message',
      'write',
      async (payload: beforeHandleMessagePayload) => {
        if (isInternalOperationContext(payload.context)) {
          // Readiness/legacy probes have no wire body; a real internal message
          // is still measured by the same bounded decoder below.
          return {
            received: payload.update === undefined
              ? null
              : extractYjsUpdateFromMessage(payload.update),
          };
        }
        const received = extractYjsUpdateFromMessage(payload.update);
        if (received === null) return {received: null};
        // A read-only viewer still answers the sync handshake with its own
        // state, and Hocuspocus never applies any of it. Authorize the message
        // as a read (which still enforces expiry and the tree generation)
        // instead of closing viewers who only completed the handshake; a
        // connection that becomes writable is re-authorized by onTokenSync
        // first, so its updates still require write.
        const readOnlyConnection = payload.connection?.readOnly === true;
        await revalidateCollaborationContext(
          payload.documentName,
          payload.context,
          received.kind === 'state-vector' || readOnlyConnection ? 'read' : 'write',
          options.treeRooms,
        );
        return {received};
      },
      async (
        payload: beforeHandleMessagePayload,
        {received}: {received: ReturnType<typeof extractYjsUpdateFromMessage>},
      ) => {
        if (received === null) return;
        if (received.kind === 'state-vector') return;
        // A read-only connection never has its handshake state applied, so
        // there is no mutation to measure or rate-limit. Leaving it here also
        // avoids charging a viewer the write budget for merely connecting.
        if (payload.connection?.readOnly === true) return;
        const access = payload.context !== null && typeof payload.context === 'object'
          ? (payload.context as {access?: AccessClaims}).access : undefined;
        if (access !== undefined) {
          const allowed = await (options.rateLimiter ?? sharedRateLimiter()).take({
            bucket: 'write', principal: access.actor.id, documentId: payload.documentName, limit: 60,
          });
          if (!allowed) throw new Error('Write rate limit exceeded');
        }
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
    ),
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
          // Legacy configurations without a tree invalidator keep the
          // rejecting contract their probes assert. A production server must
          // never reject: Hocuspocus invokes onChange without awaiting it, so
          // an escaping error (for example a server-origin change arriving
          // after an expired connection) is an unhandled rejection that kills
          // the process and every room it hosts.
          if (options.treeRooms === undefined || payload.instance === undefined) throw error;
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
      redisExtension,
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
    getInstance: () => {
      if (hocuspocus === null) throw new Error('Collaboration server is not listening');
      return hocuspocus;
    },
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
