import {Database} from '@hocuspocus/extension-database';
import {
  Server,
  type Hocuspocus,
  type ServerConfiguration,
} from '@hocuspocus/server';

import {
  authenticateConnection,
  hasCapability,
  type AccessClaims,
  type Actor,
  type DocumentRole,
} from './auth.js';
import {getDocumentLocation, getDocumentState} from './db.js';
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
    async onAuthenticate({documentName, token, connectionConfig}) {
      return authorizeCollaborationConnection(
        documentName,
        token,
        connectionConfig,
      );
    },
    // Hocuspocus 4.9 token sync. The provider sends a refreshed token over the
    // live connection; re-verify it here instead of forcing a reconnect (which
    // would drop unsynced local edits and resync the whole document). The
    // reset to false matters: an earlier read-only verdict must not stick when
    // the refreshed claims can write.
    async onTokenSync({
      documentName,
      token,
      connectionConfig,
      connection,
    }) {
      connectionConfig.readOnly = false;
      try {
        const context = await authorizeCollaborationConnection(
          documentName,
          token,
          connectionConfig,
        );
        connection.readOnly = connectionConfig.readOnly;
        connection.context = context;
        return context;
      } catch {
        // Fail closed: a rejected refresh must not leave a connection that was
        // previously read-only able to write. Hocuspocus closes the document
        // connection with this reason, which the client treats as an auth
        // failure and recovers from with its bounded refresh loop.
        connectionConfig.readOnly = true;
        connection.readOnly = true;
        throw Object.assign(new Error(TOKEN_SYNC_UNAUTHORIZED_REASON), {
          code: 4401,
          reason: TOKEN_SYNC_UNAUTHORIZED_REASON,
        });
      }
    },
    async onChange(payload) {
      // A redis-origin update was applied from a peer instance's publish.
      // The originating instance records the history entry; recording it
      // again here would duplicate the version row.
      if (!shouldRecordHistory(payload.transactionOrigin)) return;
      history.record(payload);
    },
    extensions: [
      // Before the Database extension: the Redis hook chain must wrap the
      // store, publishing local edits to every other instance. Its Redis
      // Redlock is disabled (lockTimeout: 0) — Postgres decides what stores.
      createRedisExtension(buildRedisConfig(env)),
      new Database({
        fetch: ({documentName}) => getDocumentState(documentName),
        // The debounced store delegates to the transactional revision
        // store: it takes the Postgres document lock, skips a stale state,
        // and merges a concurrent remote edit instead of overwriting it.
        store: ({documentName, state}) =>
          storeDocumentRevision({
            documentId: documentName,
            state,
            instanceId: getInstanceState().id,
          }).then(() => undefined),
      }),
    ],
  };
}

export async function startCollaborationServer(
  history: HistoryRecorder,
  options: {gate?: CollaborationGate} = {},
): Promise<CollaborationServer> {
  const server = new Server(
    buildCollaborationServerConfiguration(history, options),
  );

  const hocuspocus = await server.listen(env.COLLAB_PORT);
  // The metrics gauges read the live connection/room counts straight from
  // the server at scrape time, so they can never drift from its own
  // bookkeeping.
  setMetricsServerCounts(hocuspocus);
  return {server, hocuspocus};
}
