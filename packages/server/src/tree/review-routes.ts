import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import type {AccessClaims, Capability} from '../auth-types.js';
import {requireDocumentAccess} from '../auth.js';
import {getDocumentLocation} from '../db.js';
import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import {toTreeClaims, type TreeClaims} from './claims.js';
import type {TreeRoomInvalidator} from './connection-invalidator.js';
import {invalidateTreeAfterCommit} from './connection-invalidator.js';
import type {TreeEventBus} from './event-bus.js';
import {
  loadReviewTree,
  type ReviewTree,
} from './review-db.js';
import {getTreeRequirements} from './requirements.js';
import {brandTreeRouteHandler} from './route-coverage.js';
import {
  acceptSection,
  reopenSection,
  returnSection,
  submitSection,
} from './section-review.js';
import {setSectionBlockLock} from './section-locks.js';
import {loadTreeEventHead} from './tree-db.js';
import {acceptTree, reopenTree, returnTree} from './tree-review.js';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function requireUuid(value: string, field: string): string {
  if (!UUID_RE.test(value)) {
    throw new HttpError(400, `Invalid ${field}`, 'InvalidRequest');
  }
  return value;
}

function bodyFields(
  body: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (
    body === undefined ||
    body === null ||
    typeof body !== 'object' ||
    Array.isArray(body)
  ) {
    throw new HttpError(422, 'A JSON object body is required', 'InvalidRequest');
  }
  const value = body as Record<string, unknown>;
  for (const field of Object.keys(value)) {
    if (!allowed.includes(field)) {
      throw new HttpError(
        422,
        `Unknown or forbidden request field: ${field}`,
        'InvalidRequest',
      );
    }
  }
  return value;
}

function readString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(
      422,
      `${field} must be a non-empty string`,
      'InvalidRequest',
    );
  }
  return value;
}

function optionalReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new HttpError(422, 'reason must be a string', 'InvalidRequest');
  }
  return value;
}

function readLocked(value: unknown): boolean {
  if (typeof value !== 'boolean') {
    throw new HttpError(422, 'locked must be a boolean', 'InvalidRequest');
  }
  return value;
}

function readNodeIds(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((entry) => typeof entry !== 'string' || entry.length === 0)
  ) {
    throw new HttpError(
      422,
      'nodeIds must be a non-empty array of node ids',
      'InvalidRequest',
    );
  }
  return [...(value as string[])];
}

function denied(): HttpError {
  return new HttpError(403, 'Tree access denied', 'TreeForbidden');
}

function selectTreeClaims(
  access: AccessClaims,
  tree: ReviewTree,
  resource: {bucket: string; key: string},
): TreeClaims {
  const treeWide = toTreeClaims(access, {
    treeId: tree.documentId,
    bucket: resource.bucket,
    key: resource.key,
  });
  if (treeWide !== null) return treeWide;
  for (const row of tree.rows) {
    if (row.contentDocumentId === null) continue;
    const section = toTreeClaims(access, {
      treeId: tree.documentId,
      bucket: resource.bucket,
      key: resource.key,
      nodeId: row.id,
      documentId: row.contentDocumentId,
    });
    if (section !== null) return section;
  }
  throw denied();
}

function selectNodeClaims(
  access: AccessClaims,
  tree: ReviewTree,
  resource: {bucket: string; key: string},
  nodeId: string,
): TreeClaims {
  const treeWide = toTreeClaims(access, {
    treeId: tree.documentId,
    bucket: resource.bucket,
    key: resource.key,
  });
  if (treeWide !== null) return treeWide;
  const node = tree.rows.find((row) => row.id === nodeId);
  if (node === undefined || node.contentDocumentId === null) throw denied();
  const section = toTreeClaims(access, {
    treeId: tree.documentId,
    bucket: resource.bucket,
    key: resource.key,
    nodeId: node.id,
    documentId: node.contentDocumentId,
  });
  if (section === null) throw denied();
  return section;
}

async function treeForRequest(req: Request, documentId: string, capability: Capability): Promise<{
  access: AccessClaims;
  tree: ReviewTree;
  location: {id: string; bucket: string; key: string};
}> {
  const access = await requireDocumentAccess(req, documentId, capability);
  const location = await getDocumentLocation(documentId);
  if (location === null) {
    throw new HttpError(404, 'Document tree not found', 'TreeNotFound');
  }
  const tree = await loadReviewTree(pool, documentId);
  return {access, tree, location};
}

async function publishInvalidation(
  documentId: string,
  deps: {invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>},
): Promise<void> {
  const eventSeq = await loadTreeEventHead([documentId]);
  await invalidateTreeAfterCommit(documentId, eventSeq, deps.invalidator);
}

export function mountTreeReviewRoutes(
  app: express.Express,
  deps: {
    bus: TreeEventBus;
    invalidator?: Pick<TreeRoomInvalidator, 'invalidateTree'>;
  },
): void {
  app.get(
    '/api/documents/:id/tree/requirements',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const {access, location} = await treeForRequest(
        req,
        documentId,
        'read',
      );
      res.json(
        await getTreeRequirements({
          documentId,
          actor: access.actor,
          access,
          resource: {bucket: location.bucket, key: location.key},
        }),
      );
    }),
  );

  app.post(
    '/api/documents/:id/tree/sections/:nodeId/submit',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const nodeId = requireUuid(pathParam(req, 'nodeId'), 'node id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'write',
      );
      const claims = selectNodeClaims(access, tree, location, nodeId);
      const body = bodyFields(req.body, ['expectedDigest']);
      const requirement = await submitSection({
        documentId,
        nodeId,
        expectedDigest: readString(body.expectedDigest, 'expectedDigest'),
        actor: access.actor,
        claims,
      });
      await publishInvalidation(documentId, deps);
      res.json(requirement);
    }),
  );

  app.post(
    '/api/documents/:id/tree/sections/:nodeId/accept',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const nodeId = requireUuid(pathParam(req, 'nodeId'), 'node id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'review',
      );
      const claims = selectNodeClaims(access, tree, location, nodeId);
      const body = bodyFields(req.body, ['expectedDigest', 'reason']);
      const requirement = await acceptSection({
        documentId,
        nodeId,
        expectedDigest: readString(body.expectedDigest, 'expectedDigest'),
        actor: access.actor,
        claims,
        reason: optionalReason(body.reason),
      });
      await publishInvalidation(documentId, deps);
      res.json(requirement);
    }),
  );

  app.post(
    '/api/documents/:id/tree/sections/:nodeId/return',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const nodeId = requireUuid(pathParam(req, 'nodeId'), 'node id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'review',
      );
      const claims = selectNodeClaims(access, tree, location, nodeId);
      const body = bodyFields(req.body, ['expectedDigest', 'reason']);
      const requirement = await returnSection({
        documentId,
        nodeId,
        expectedDigest: readString(body.expectedDigest, 'expectedDigest'),
        actor: access.actor,
        claims,
        reason: readString(body.reason, 'reason'),
      });
      await publishInvalidation(documentId, deps);
      res.json(requirement);
    }),
  );

  app.post(
    '/api/documents/:id/tree/sections/:nodeId/reopen',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const nodeId = requireUuid(pathParam(req, 'nodeId'), 'node id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'review',
      );
      const claims = selectNodeClaims(access, tree, location, nodeId);
      const body = bodyFields(req.body, ['reason']);
      const requirement = await reopenSection({
        documentId,
        nodeId,
        actor: access.actor,
        claims,
        reason: readString(body.reason, 'reason'),
      });
      await publishInvalidation(documentId, deps);
      res.json(requirement);
    }),
  );

  app.post(
    '/api/documents/:id/tree/sections/:nodeId/blocks/:blockId/lock',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const nodeId = requireUuid(pathParam(req, 'nodeId'), 'node id');
      const blockId = requireUuid(pathParam(req, 'blockId'), 'block id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'write',
      );
      const claims = selectNodeClaims(access, tree, location, nodeId);
      const body = bodyFields(req.body, ['locked', 'reason']);
      const requirement = await setSectionBlockLock({
        documentId,
        nodeId,
        blockId,
        locked: readLocked(body.locked),
        actor: access.actor,
        claims,
        reason: optionalReason(body.reason),
      });
      await publishInvalidation(documentId, deps);
      res.json(requirement);
    }),
  );

  app.post(
    '/api/documents/:id/tree/accept',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'review',
      );
      const claims = selectTreeClaims(access, tree, location);
      const body = bodyFields(req.body, ['reason']);
      await acceptTree({
        documentId,
        actor: access.actor,
        claims,
        reason: optionalReason(body.reason),
      });
      await publishInvalidation(documentId, deps);
      res.json(
        await getTreeRequirements({
          documentId,
          actor: access.actor,
          access,
          resource: {bucket: location.bucket, key: location.key},
        }),
      );
    }),
  );

  app.post(
    '/api/documents/:id/tree/return',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'review',
      );
      const claims = selectTreeClaims(access, tree, location);
      const body = bodyFields(req.body, ['nodeIds', 'reason']);
      await returnTree({
        documentId,
        nodeIds: readNodeIds(body.nodeIds),
        actor: access.actor,
        claims,
        reason: readString(body.reason, 'reason'),
      });
      await publishInvalidation(documentId, deps);
      res.json(
        await getTreeRequirements({
          documentId,
          actor: access.actor,
          access,
          resource: {bucket: location.bucket, key: location.key},
        }),
      );
    }),
  );

  app.post(
    '/api/documents/:id/tree/reopen',
    asyncRoute(async (req, res) => {
      const documentId = requireUuid(pathParam(req, 'id'), 'document id');
      const {access, tree, location} = await treeForRequest(
        req,
        documentId,
        'review',
      );
      const claims = selectTreeClaims(access, tree, location);
      const body = bodyFields(req.body, ['reason']);
      await reopenTree({
        documentId,
        actor: access.actor,
        claims,
        reason: readString(body.reason, 'reason'),
      });
      await publishInvalidation(documentId, deps);
      res.json(
        await getTreeRequirements({
          documentId,
          actor: access.actor,
          access,
          resource: {bucket: location.bucket, key: location.key},
        }),
      );
    }),
  );
}
