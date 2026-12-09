import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import type {AccessClaims} from '../auth-types.js';
import {
  requireDocumentAccess,
} from '../auth.js';
import type {ContentEventSource} from '../content-events.js';
import {hasCanonicalTreeGrant, toTreeClaims} from './claims.js';
import {HttpError} from '../types.js';
import {brandTreeRouteHandler} from './route-coverage.js';
import type {
  TreeEventHub,
  TreeEventStreamMessage,
} from './event-hub.js';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const MAX_DOCUMENTS = 50;
const DEFAULT_HEARTBEAT_MS = 15_000;

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return brandTreeRouteHandler((req, res, next) => {
    void handler(req, res).catch(next);
  });
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value ?? null;
}

function requireUuid(value: string): string {
  if (!UUID_RE.test(value)) {
    throw new HttpError(400, 'Invalid document id', 'InvalidRequest');
  }
  return value;
}

function parseDocuments(req: Request): string[] {
  const raw = req.query.documents;
  const value = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(
      400,
      'documents must list at least one document id',
      'InvalidRequest',
    );
  }
  const ids = [
    ...new Set(
      value
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
  if (ids.length === 0) {
    throw new HttpError(
      400,
      'documents must list at least one document id',
      'InvalidRequest',
    );
  }
  if (ids.length > MAX_DOCUMENTS) {
    throw new HttpError(
      400,
      `A stream may follow at most ${MAX_DOCUMENTS} documents`,
      'InvalidRequest',
    );
  }
  return ids.map(requireUuid);
}

function parseCursor(req: Request): string | null {
  const header = headerValue(req.headers['last-event-id']);
  const query = req.query.afterEventSeq;
  const queryValue = Array.isArray(query) ? query[0] : query;
  const selected =
    header !== null && header.trim() !== ''
      ? header
      : typeof queryValue === 'string'
        ? queryValue
        : null;
  return selected === null || selected.trim() === '' ? null : selected.trim();
}

function legacyCursor(raw: string | null): number | null {
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, 'Last-Event-ID must be a non-negative integer', 'InvalidRequest');
  }
  const cursor = Number(raw);
  if (!Number.isSafeInteger(cursor)) {
    throw new HttpError(400, 'Last-Event-ID must be a non-negative integer', 'InvalidRequest');
  }
  return cursor;
}

function formatMessage(message: TreeEventStreamMessage): string {
  if (message.type === 'recipient') {
    return [
      `event: ${message.delivery.type}`,
      `id: ${message.delivery.cursor}`,
      `data: ${JSON.stringify(message.delivery)}`,
      '',
      '',
    ].join('\n');
  }
  if (message.type === 'reset') {
    return [
      'event: tree.reset',
      `id: ${message.eventSeq}`,
      `data: ${JSON.stringify({
        documentId: message.documentId,
        treeVersion: message.treeVersion,
        snapshot: message.snapshot,
      })}`,
      '',
      '',
    ].join('\n');
  }

  return [
    `id: ${message.eventSeq}`,
    `data: ${JSON.stringify({
      documentId: message.documentId,
      treeVersion: message.treeVersion,
      event: message.event,
    })}`,
    '',
    '',
  ].join('\n');
}

export function allowTreeEventForRecipient(
  _message: TreeEventStreamMessage,
): boolean {
  return true;
}

export type TreeEventStreamDeps = {
  hub: TreeEventHub;
  heartbeatMs?: number;
  /**
   * Resolve the document's address and pinned-tree status for canonical grant
   * admission. When absent, streams keep the legacy unpinned behavior used by
   * unit tests.
   */
  loadTreeAccess?: (input: {
    documentId: string;
    access: AccessClaims;
  }) => Promise<{bucket: string; key: string; pinned: boolean} | null>;
};

/**
 * `GET /api/events?documents=:id,:id` — one SSE stream per tab.
 *
 * Every document is authorized before the stream opens. The stream carries
 * only filtered events and reset snapshots; the hub reads the durable
 * `event_seq` log, so the connection is stateless and resumable.
 */
export function mountTreeEventStream(
  app: express.Express,
  deps: TreeEventStreamDeps,
): void {
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  app.get(
    '/api/events',
    asyncRoute(async (req, res) => {
      const documents = parseDocuments(req);
      const rawCursor = parseCursor(req);
      const access = await Promise.all(
        documents.map((documentId) =>
          requireDocumentAccess(req, documentId, 'read'),
        ),
      );
      const primaryAccess = access[0]!;
      const accessByDocument = new Map(
        documents.map((documentId, index) => [documentId, access[index]!]),
      );
      const accessStates = await Promise.all(
        documents.map(async (documentId, index) => {
          if (deps.loadTreeAccess === undefined) {
            return {pinned: false, canonical: null};
          }
          const resource = await deps.loadTreeAccess({
            documentId,
            access: access[index]!,
          });
          if (resource === null) {
            throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
          }
          const canonical = toTreeClaims(access[index]!, {
            treeId: documentId,
            bucket: resource.bucket,
            key: resource.key,
          });
          if (resource.pinned && canonical === null) {
            // A pinned tree requires a matching canonical grant. A top-level
            // owner, wildcard, or grantless token is not authority over an
            // arbitrary tree; a section grant is enough to stay admitted.
            if (
              !hasCanonicalTreeGrant(access[index]!, {
                treeId: documentId,
                bucket: resource.bucket,
                key: resource.key,
              })
            ) {
              throw new HttpError(403, 'Tree access denied', 'TreeForbidden');
            }
          }
          return {pinned: resource.pinned, canonical};
        }),
      );
      const legacyOwner = access.every((recipient, index) => {
        if (recipient.role !== 'owner') return false;
        const state = accessStates[index]!;
        if (!state.pinned) return true;
        return (
          state.canonical !== null &&
          state.canonical.scope === 'tree-wide' &&
          state.canonical.role === 'owner'
        );
      });

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Connection', 'keep-alive');
      res.setTimeout(0);
      res.socket?.setNoDelay(true);
      res.flushHeaders();
      res.write(': connected\n\n');

      let subscription: {close(): void} | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;

      const closeTransport = (): void => {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      };

      const cleanup = (): void => {
        if (heartbeat !== null) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (expiryTimer !== null) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
        subscription?.close();
        subscription = null;
      };
      res.on('close', cleanup);

      subscription = await deps.hub.subscribe({
        documents,
        access: primaryAccess,
        accessByDocument,
        claims: legacyOwner ? {role: 'owner'} : {role: 'viewer'},
        lastEventSeq: legacyOwner ? legacyCursor(rawCursor) : null,
        recipientCursor: legacyOwner ? null : rawCursor,
        closeTransport,
        send(message) {
          if (res.writableEnded || res.destroyed) {
            return false;
          }
          const recipient = accessByDocument.get(message.documentId);
          if (recipient === undefined || !allowTreeEventForRecipient(message)) {
            // The event log cursor may advance, but owner-only audit payload and
            // its diff hash never cross the recipient boundary.
            return true;
          }
          const accepted = res.write(formatMessage(message));
          if (!accepted) {
            // A slow client is disconnected, not buffered without bound. It
            // resumes from its last event_seq on reconnect.
            closeTransport();
            return false;
          }
          return true;
        },
      });

      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }

      // Subscribed and replayed: the stream is now attached to live events.
      res.write(': ready\n\n');
      if (primaryAccess.expiresAt !== undefined) {
        expiryTimer = setTimeout(() => {
          closeTransport();
          cleanup();
        }, Math.max(0, primaryAccess.expiresAt - Date.now()));
        expiryTimer.unref();
      }
      heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        if (!res.write(': heartbeat\n\n')) {
          closeTransport();
          cleanup();
        }
      }, heartbeatMs);
      heartbeat.unref();
    }),
  );
}

export type ContentEventStreamDeps = {
  source: ContentEventSource;
  heartbeatMs?: number;
};

/**
 * `GET /api/content-events?documents=:id,:id` — transient content wake-ups for
 * preview readers. Every document is authorized first; a message names only
 * the content document that changed, so the client refetches that one
 * preview. The stream is not a replay log.
 */
export function mountContentEventStream(
  app: express.Express,
  deps: ContentEventStreamDeps,
): void {
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  app.get(
    '/api/content-events',
    asyncRoute(async (req, res) => {
      const documents = parseDocuments(req);
      const access = await Promise.all(
        documents.map((documentId) =>
          requireDocumentAccess(req, documentId, 'read'),
        ),
      );

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Connection', 'keep-alive');
      res.setTimeout(0);
      res.socket?.setNoDelay(true);
      res.flushHeaders();
      res.write(': connected\n\n');

      const followed = new Set(documents);
      let unsubscribe: (() => void) | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;

      const closeTransport = (): void => {
        if (!res.writableEnded && !res.destroyed) res.end();
      };

      const cleanup = (): void => {
        if (heartbeat !== null) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        if (expiryTimer !== null) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
        unsubscribe?.();
        unsubscribe = null;
      };
      res.on('close', cleanup);

      unsubscribe = deps.source.subscribe((change) => {
        if (!followed.has(change.documentId)) return;
        if (res.writableEnded || res.destroyed) return;
        if (!res.write(`event: document.changed\ndata: ${JSON.stringify(change)}\n\n`)) {
          closeTransport();
          cleanup();
        }
      });

      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }

      res.write(': ready\n\n');
      const expiresAt = access
        .map((claims) => claims.expiresAt)
        .filter((value): value is number => typeof value === 'number')
        .sort((left, right) => left - right)[0];
      if (expiresAt !== undefined) {
        expiryTimer = setTimeout(() => {
          closeTransport();
          cleanup();
        }, Math.max(0, expiresAt - Date.now()));
        expiryTimer.unref();
      }
      heartbeat = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        if (!res.write(': heartbeat\n\n')) {
          closeTransport();
          cleanup();
        }
      }, heartbeatMs);
      heartbeat.unref();
    }),
  );
}
