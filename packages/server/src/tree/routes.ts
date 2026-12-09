import {createHash} from 'node:crypto';

import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import {
  requireDocumentAccess,
  type AccessClaims,
} from '../auth.js';
import {HttpError} from '../types.js';
import {getDocumentLocation} from '../db.js';
import type {TreeHostRegistry} from '../templates/tree-manifest.js';
import {brandTreeRouteHandler} from './route-coverage.js';
import {requireTreeMetadataAccess} from './content-access.js';
import {toTreeClaims as selectCurrentTreeClaims, isReservedTreeOwner} from './claims.js';
import type {TreeEventBus} from './event-bus.js';
import {listTreeHistory, loadTreeVersionDetail} from './history.js';
import {mountTreeAuthoringRoutes} from './authoring-routes.js';
import {restoreTreeVersion} from './restore.js';
import {loadFilteredTree} from './tree-db.js';
import type {TreeClaims, TreeSnapshot} from './types.js';
import {applyTreeTemplate, previewTreeTemplate} from './upgrade.js';
import {toRecipientTreeSnapshot, type RecipientTreeSnapshot} from './recipient-events.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** History page size when the caller does not ask for one. */
const DEFAULT_HISTORY_LIMIT = 50;
/** Upper bound for a requested history page. */
const MAX_HISTORY_LIMIT = 100;

function asyncRoute(
  handler: (req: Request, res: Response) => Promise<void>,
): RequestHandler {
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

/**
 * The OpenAPI schemas declare additionalProperties: false. Reject any field the
 * contract does not name so an undocumented authority-bearing property can
 * never ride along with an otherwise valid body.
 */
function bodyFields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(422, 'A JSON object body is required', 'InvalidRequest');
  }
  const value = body as Record<string, unknown>;
  for (const field of Object.keys(value)) {
    if (!allowed.includes(field)) {
      throw new HttpError(422, `Unknown or forbidden request field: ${field}`, 'InvalidRequest');
    }
  }
  return value;
}

async function upgradeClaims(documentId: string, claims: AccessClaims) {
  const location = await getDocumentLocation(documentId);
  if (location === null) throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  const selected = selectCurrentTreeClaims(claims, {
    treeId: documentId, bucket: location.bucket, key: location.key,
  });
  if (selected === null || !isReservedTreeOwner(selected)) {
    throw new HttpError(403, 'Only the unbound tree-wide owner may upgrade this tree', 'TreeForbidden');
  }
  return selected;
}

function parsePositiveInteger(raw: unknown, field: string): number {
  const parsed =
    typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new HttpError(400, `${field} must be a positive integer`, 'InvalidRequest');
  }
  return parsed;
}

function parseHistoryLimit(raw: unknown): number {
  if (raw === undefined) return DEFAULT_HISTORY_LIMIT;
  const limit = parsePositiveInteger(raw, 'limit');
  if (limit > MAX_HISTORY_LIMIT) {
    throw new HttpError(400, `limit must be an integer between 1 and ${MAX_HISTORY_LIMIT}`, 'InvalidRequest');
  }
  return limit;
}

function parseBeforeVersion(raw: unknown): number | undefined {
  return raw === undefined ? undefined : parsePositiveInteger(raw, 'beforeVersion');
}

function readRestoreVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(422, 'version must be a positive integer', 'InvalidRequest');
  }
  return value;
}

function treeEtag(snapshot: TreeSnapshot | RecipientTreeSnapshot): string {
  const projection = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 16);
  if ('treeVersion' in snapshot && typeof snapshot.treeVersion === 'number') {
    return `"tree-${snapshot.treeVersion}-${projection}"`;
  }
  return `"tree-recipient-${projection}"`;
}

function ownerProjection(access: AccessClaims, documentId: string): boolean {
  if (access.role !== 'owner') return false;
  if (access.wildcard === true || access.treeGrants === undefined) return true;
  return access.treeGrants.some((grant) =>
    grant.treeId === documentId && grant.role === 'owner' &&
    grant.nodeId === undefined && grant.documentId === undefined
  );
}

function recipientClaims(access: AccessClaims, snapshot: TreeSnapshot): TreeClaims {
  if (snapshot.scope !== 'section') return {role: access.role};
  const grant = access.treeGrants?.find((candidate) =>
    candidate.treeId === snapshot.documentId && candidate.nodeId !== undefined && candidate.documentId !== undefined,
  );
  return grant === undefined ? {role: access.role} : {
    role: access.role, scope: 'section',
    binding: {nodeId: grant.nodeId, documentId: grant.documentId},
  };
}

export function mountTreeRoutes(
  app: express.Express,
  deps: {bus: TreeEventBus; hostRegistry?: TreeHostRegistry},
): void {
  app.get(
    '/api/documents/:id/tree/metadata',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const metadata = await requireTreeMetadataAccess(req, documentId);
      res.json({
        id: metadata.treeId,
        bucket: metadata.bucket,
        key: metadata.key,
        kind: 'tree',
        contentDocumentId:
          metadata.treeId === documentId ? null : documentId,
      });
    }),
  );

  mountTreeAuthoringRoutes(app, deps);

  app.get(
    '/api/documents/:id/tree',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const claims = await requireDocumentAccess(req, documentId, 'read');
      const snapshot = await loadFilteredTree({
        documentId,
        claims: {role: claims.role},
        accessClaims: claims,
      });
      if (snapshot === null) {
        throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
      }
      const projected = ownerProjection(claims, documentId) ? snapshot : toRecipientTreeSnapshot(snapshot, recipientClaims(claims, snapshot));

      const etag = treeEtag(projected);
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'private, no-cache');
      res.setHeader('Vary', 'Authorization');
      if (headerValue(req.headers['if-none-match']) === etag) {
        res.status(304).end();
        return;
      }
      res.json(projected);
    }),
  );

  app.post(
    '/api/documents/:id/tree/template/preview',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const access = await requireDocumentAccess(req, documentId, 'owner');
      const claims = await upgradeClaims(documentId, access);
      const body = bodyFields(req.body, ['templateVersion']);
      res.json(await previewTreeTemplate({
        documentId,
        templateVersion: readString(body.templateVersion, 'templateVersion'),
        claims,
        ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
      }));
    }),
  );

  app.post(
    '/api/documents/:id/tree/template/apply',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const access = await requireDocumentAccess(req, documentId, 'owner');
      const claims = await upgradeClaims(documentId, access);
      const baseVersion = parseTreeVersion(req.headers['if-match']);
      if (baseVersion === null) {
        throw new HttpError(428, 'If-Match: "tree-<version>" is required', 'TreeVersionRequired');
      }
      const body = bodyFields(req.body, ['templateVersion', 'planHash']);
      res.json(await applyTreeTemplate({
        documentId, baseVersion, actor: access.actor, claims, bus: deps.bus,
        templateVersion: readString(body.templateVersion, 'templateVersion'),
        planHash: readString(body.planHash, 'planHash'),
        ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
      }));
    }),
  );

  // Owner-only structure history: the list names every node, including
  // deleted and hidden ones, so it must never reach a non-owner.
  app.get(
    '/api/documents/:id/tree/history',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const access = await requireDocumentAccess(req, documentId, 'owner');
      await upgradeClaims(documentId, access);
      res.json(
        await listTreeHistory({
          documentId,
          limit: parseHistoryLimit(req.query.limit),
          beforeVersion: parseBeforeVersion(req.query.beforeVersion),
        }),
      );
    }),
  );

  // Owner-only version detail: the frozen snapshot and its diff also expose
  // hidden and deleted nodes.
  app.get(
    '/api/documents/:id/tree/versions/:version',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const access = await requireDocumentAccess(req, documentId, 'owner');
      await upgradeClaims(documentId, access);
      const version = parsePositiveInteger(pathParam(req, 'version'), 'version');
      const detail = await loadTreeVersionDetail({documentId, version});
      if (detail === null) {
        throw new HttpError(
          404,
          `Tree version not found: ${version}`,
          'TreeVersionNotFound',
        );
      }
      res.json(detail);
    }),
  );

  // Owner-only restore: rewrites the live structure from a recorded version
  // under the same optimistic-concurrency contract as the move route.
  app.post(
    '/api/documents/:id/tree/restore',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'));
      const access = await requireDocumentAccess(req, documentId, 'owner');
      const claims = await upgradeClaims(documentId, access);
      const baseVersion = parseTreeVersion(req.headers['if-match']);
      if (baseVersion === null) {
        throw new HttpError(
          428,
          'If-Match: "tree-<version>" is required',
          'TreeVersionRequired',
        );
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      res.json(
        await restoreTreeVersion({
          documentId,
          version: readRestoreVersion(body.version),
          baseVersion,
          actor: access.actor,
          claims,
          bus: deps.bus,
          ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
        }),
      );
    }),
  );
}
