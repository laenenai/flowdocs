import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import {requireDocumentAccess} from './auth.js';
import type {CommentEventSource} from './comment-events.js';
import {HttpError} from './types.js';
import {brandTreeRouteHandler} from './tree/route-coverage.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The comments stream keeps the live-comments 25 s cadence, deliberately
// not the 15 s tree default. Exported so tests can pin the divergence and
// the OpenAPI prose can be held against it.
export const DEFAULT_HEARTBEAT_MS = 25_000;

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  // Branded like every other document route: the wrapper default-denies a
  // request whose route is missing from TREE_ROUTE_COVERAGE, and readiness
  // certifies the wrapper's presence on the live router.
  return brandTreeRouteHandler((req, res, next) => {
    void handler(req, res).catch(next);
  });
}

function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, `Missing ${name}`, 'InvalidRequest');
  }
  return value;
}

function requireUuid(value: string): string {
  if (!UUID_RE.test(value)) {
    throw new HttpError(400, 'Invalid document id', 'InvalidRequest');
  }
  return value;
}

export type CommentEventStreamDeps = {
  source: CommentEventSource;
  heartbeatMs?: number;
};

/**
 * `GET /api/documents/:id/comments/events` — the comment change signal.
 *
 * `read` is authorized before the stream opens; a denial is the same JSON
 * error the comments API returns, never an open stream. The payload is the
 * identifier-only `CommentEvent` the Postgres listener fans out — comment
 * bodies stay behind the comments API, which the client refetches on every
 * event. Like the content wake-up stream this is not a replay log: a missed
 * event only means the client's next poll or reconnect catches up.
 */
export function mountCommentEventStream(
  app: express.Express,
  deps: CommentEventStreamDeps,
): void {
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

  app.get(
    '/api/documents/:id/comments/events',
    asyncRoute(async (req, res) => {
      const id = requireUuid(pathParam(req, 'id'));
      const access = await requireDocumentAccess(req, id, 'read');

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Connection', 'keep-alive');
      res.setTimeout(0);
      res.socket?.setNoDelay(true);
      res.flushHeaders();
      res.write(': connected\n\n');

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

      unsubscribe = deps.source.subscribe(id, (event) => {
        if (res.writableEnded || res.destroyed) return;
        if (!res.write(`event: comments\ndata: ${JSON.stringify(event)}\n\n`)) {
          // A slow client is disconnected, not buffered without bound; it
          // refetches on reconnect.
          closeTransport();
          cleanup();
        }
      });

      if (res.writableEnded || res.destroyed) {
        cleanup();
        return;
      }

      res.write(': ready\n\n');
      if (access.expiresAt !== undefined) {
        expiryTimer = setTimeout(() => {
          closeTransport();
          cleanup();
        }, Math.max(0, access.expiresAt - Date.now()));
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
