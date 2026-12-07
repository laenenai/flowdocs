import {createHash} from 'node:crypto';

import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import {
  requireDocumentAccess,
  type AccessClaims,
} from '../auth.js';
import {HttpError} from '../types.js';
import type {TreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';
import {loadFilteredTree} from './tree-db.js';
import type {TreeClaims, TreeSnapshot} from './types.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
  return (req, res, next) => {
    void handler(req, res).catch(next);
  };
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

function toTreeClaims(claims: AccessClaims): TreeClaims {
  return {role: claims.role};
}

function headerValue(value: string | string[] | undefined): string | null {
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return value ?? null;
}

function parseTreeVersion(value: string | string[] | undefined): number | null {
  const raw = headerValue(value);
  if (raw === null) {
    return null;
  }
  const match = /^"?tree-(\d+)"?$/.exec(raw.trim());
  if (match === null) {
    return null;
  }
  const version = Number(match[1]);
  return Number.isSafeInteger(version) ? version : null;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(422, `${field} must be a non-empty string`, 'InvalidRequest');
  }
  return value;
}

function readPosition(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new HttpError(
      422,
      'position must be a non-negative integer',
      'InvalidRequest',
    );
  }
  return value;
}

function treeEtag(snapshot: TreeSnapshot): string {
  // The same version produces different bodies for different callers, so the
  // validator must cover the projection, not only the version.
  const projection = createHash('sha256')
    .update(JSON.stringify(snapshot))
    .digest('hex')
    .slice(0, 16);
  return `"tree-${snapshot.treeVersion}-${projection}"`;
}

export function mountTreeRoutes(
  app: express.Express,
  deps: {bus: TreeEventBus},
): void {
  app.get(
    '/api/documents/:id/tree',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, documentId, 'read');
      const snapshot = await loadFilteredTree({
        documentId,
        claims: toTreeClaims(claims),
      });
      if (snapshot === null) {
        throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
      }

      const etag = treeEtag(snapshot);
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('Vary', 'Authorization');
      if (headerValue(req.headers['if-none-match']) === etag) {
        res.status(304).end();
        return;
      }
      res.json(snapshot);
    }),
  );

  app.post(
    '/api/documents/:id/tree/move',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, documentId, 'read');
      const baseVersion = parseTreeVersion(req.headers['if-match']);
      if (baseVersion === null) {
        throw new HttpError(
          428,
          'If-Match: "tree-<version>" is required',
          'TreeVersionRequired',
        );
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await moveNode({
        documentId,
        nodeId: readString(body.nodeId, 'nodeId'),
        parentId: readString(body.parentId, 'parentId'),
        position: readPosition(body.position),
        baseVersion,
        actor: claims.actor,
        claims: toTreeClaims(claims),
        bus: deps.bus,
      });

      res.json({
        treeVersion: result.treeVersion,
        node: result.node,
      });
    }),
  );
}
