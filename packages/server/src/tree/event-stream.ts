import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import {
  requireDocumentAccess,
  type AccessClaims,
} from '../auth.js';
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
  message: TreeEventStreamMessage,
  access: AccessClaims,
  documentId: string,
): boolean {
  if (message.type !== 'event') return true;
  const type = String(message.event.type);
  if (type !== 'tree.migration.applied' && type !== 'tree.migration.grants.approved') {
    return true;
  }
  if (access.wildcard === true) return true;
  return access.treeGrants?.some((grant) =>
    grant.treeId === documentId && grant.role === 'owner' &&
    grant.nodeId === undefined && grant.documentId === undefined
  ) === true;
}

export type TreeEventStreamDeps = {
  hub: TreeEventHub;
  heartbeatMs?: number;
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
      const legacyOwner = access.every((recipient, index) => {
        if (recipient.role !== 'owner') return false;
        if (recipient.wildcard === true || recipient.treeGrants === undefined) return true;
        return recipient.treeGrants.some((grant) =>
          grant.treeId === documents[index] && grant.role === 'owner' &&
          grant.nodeId === undefined && grant.documentId === undefined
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
          if (recipient === undefined || !allowTreeEventForRecipient(message, recipient, message.documentId)) {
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
