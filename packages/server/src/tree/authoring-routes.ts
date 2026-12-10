import type {Request, RequestHandler, Response} from 'express';
import type express from 'express';

import {requireDocumentAccess, type AccessClaims} from '../auth.js';
import {getDocumentLocation} from '../db.js';
import type {TreeHostRegistry} from '../templates/tree-manifest.js';
import {HttpError} from '../types.js';
import {addTreeNode, findSectionNodeByContentDocument, removeTreeNode, renameSectionTitle, renameTreeNode} from './authoring.js';
import {isReservedTreeOwner, toTreeClaims as selectTreeClaims} from './claims.js';
import type {TreeEventBus} from './event-bus.js';
import {moveNode} from './move.js';
import {brandTreeRouteHandler} from './route-coverage.js';
import type {TreeClaims} from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TEMPLATE_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const MAX_ID_LENGTH = 200;
const MAX_LABEL_BYTES = 256;

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>): RequestHandler {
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
  if (!UUID_RE.test(value)) throw new HttpError(400, 'Invalid document id', 'InvalidRequest');
  return value;
}

function headerValue(value: string | string[] | undefined): string | null {
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

function requiredVersion(value: string | string[] | undefined): number {
  const raw = headerValue(value);
  const match = raw === null ? null : /^"?tree-(\d+)"?$/.exec(raw.trim());
  const version = match === null ? Number.NaN : Number(match[1]);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new HttpError(428, 'If-Match: "tree-<version>" is required', 'TreeVersionRequired');
  }
  return version;
}

async function authorizeOwner(documentId: string, req: Request): Promise<{
  access: AccessClaims;
  claims: TreeClaims;
}> {
  const access = await requireDocumentAccess(req, documentId, 'read');
  const location = await getDocumentLocation(documentId);
  const selected = location === null ? null : selectTreeClaims(access, {
    treeId: documentId, bucket: location.bucket, key: location.key,
  });
  if (selected === null || !isReservedTreeOwner(selected)) {
    throw new HttpError(403, 'Only the unbound tree-wide owner may edit tree structure', 'TreeForbidden');
  }
  return {access, claims: selected};
}

function bodyFields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (body === undefined || body === null) {
    if (allowed.length === 0) return {};
    throw new HttpError(422, 'A JSON object body is required', 'InvalidRequest');
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(422, 'The request body must be a JSON object', 'InvalidRequest');
  }
  const value = body as Record<string, unknown>;
  for (const field of Object.keys(value)) {
    if (!allowed.includes(field)) {
      throw new HttpError(422, `Unknown or forbidden request field: ${field}`, 'InvalidRequest');
    }
  }
  return value;
}

function requiredId(value: unknown, field: string): string {
  if (
    typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH ||
    CONTROL_RE.test(value)
  ) {
    throw new HttpError(422, `${field} must be a bounded non-empty id`, 'InvalidRequest');
  }
  return value;
}

function templateKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || !TEMPLATE_KEY_RE.test(value)) {
    throw new HttpError(422, `${field} is not a valid pinned template reference`, 'TreeTemplateReferenceInvalid');
  }
  return value;
}

function placementKey(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !TEMPLATE_KEY_RE.test(value)) {
    throw new HttpError(422, 'placementKey must be null or a declared placement key', 'TreeTemplateReferenceInvalid');
  }
  return value;
}

function position(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(422, 'position must be a non-negative safe integer', 'TreeInvalidPosition');
  }
  return value;
}

function label(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || CONTROL_RE.test(value)) {
    throw new HttpError(422, 'label must be a non-empty string without controls', 'InvalidRequest');
  }
  const normalized = value.normalize('NFC');
  if (Buffer.byteLength(normalized, 'utf8') > MAX_LABEL_BYTES) {
    throw new HttpError(422, `label exceeds ${MAX_LABEL_BYTES} normalized UTF-8 bytes`, 'InvalidRequest');
  }
  return normalized;
}

export function mountTreeAuthoringRoutes(
  app: express.Express,
  deps: {bus: TreeEventBus; hostRegistry?: TreeHostRegistry},
): void {
  app.post('/api/documents/:id/tree/nodes', asyncRoute(async (req, res) => {
    const documentId = requireUuid(pathParam(req, 'id'));
    const {access, claims} = await authorizeOwner(documentId, req);
    const baseVersion = requiredVersion(req.headers['if-match']);
    const body = bodyFields(req.body, ['parentId', 'sectionTypeKey', 'placementKey', 'position', 'label']);
    const placement = placementKey(body.placementKey);
    const result = await addTreeNode({
      documentId,
      parentId: requiredId(body.parentId, 'parentId'),
      sectionTypeKey: templateKey(body.sectionTypeKey, 'sectionTypeKey'),
      placementKey: placement,
      position: position(body.position),
      ...(body.label === undefined ? {} : {label: label(body.label)}),
      baseVersion,
      actor: access.actor,
      claims,
      bus: deps.bus,
      ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
    });
    res.status(201).json(result);
  }));

  app.patch('/api/documents/:id/tree/nodes/:nodeId', asyncRoute(async (req, res) => {
    const documentId = requireUuid(pathParam(req, 'id'));
    const {access, claims} = await authorizeOwner(documentId, req);
    const baseVersion = requiredVersion(req.headers['if-match']);
    const body = bodyFields(req.body, ['label']);
    res.json(await renameTreeNode({
      documentId,
      nodeId: requiredId(pathParam(req, 'nodeId'), 'nodeId'),
      label: label(body.label),
      baseVersion,
      actor: access.actor,
      claims,
      bus: deps.bus,
      ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
    }));
  }));

  app.delete('/api/documents/:id/tree/nodes/:nodeId', asyncRoute(async (req, res) => {
    const documentId = requireUuid(pathParam(req, 'id'));
    const {access, claims} = await authorizeOwner(documentId, req);
    const baseVersion = requiredVersion(req.headers['if-match']);
    bodyFields(req.body, []);
    res.json(await removeTreeNode({
      documentId,
      nodeId: requiredId(pathParam(req, 'nodeId'), 'nodeId'),
      baseVersion,
      actor: access.actor,
      claims,
      bus: deps.bus,
      ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
    }));
  }));

  app.patch('/api/documents/:id/section-title', asyncRoute(async (req, res) => {
    const contentDocumentId = requireUuid(pathParam(req, 'id'));
    const access = await requireDocumentAccess(req, contentDocumentId, 'write');
    const baseVersion = requiredVersion(req.headers['if-match']);
    const body = bodyFields(req.body, ['label']);
    const target = await findSectionNodeByContentDocument(contentDocumentId);
    if (target === null) throw new HttpError(404, 'Section not found', 'SectionNotFound');
    const location = await getDocumentLocation(target.treeId);
    if (location === null) throw new HttpError(404, 'Document not found');
    const claims = selectTreeClaims(access, {
      treeId: target.treeId, bucket: location.bucket, key: location.key,
      nodeId: target.nodeId, documentId: contentDocumentId,
    });
    if (claims === null) throw new HttpError(403, 'Tree access denied', 'TreeForbidden');
    res.json(await renameSectionTitle({
      documentId: target.treeId,
      nodeId: target.nodeId,
      contentDocumentId,
      label: label(body.label),
      baseVersion,
      actor: access.actor,
      claims,
      bus: deps.bus,
      ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
    }));
  }));

  app.post('/api/documents/:id/tree/move', asyncRoute(async (req, res) => {
    const documentId = requireUuid(pathParam(req, 'id'));
    const {access, claims} = await authorizeOwner(documentId, req);
    const baseVersion = requiredVersion(req.headers['if-match']);
    const body = bodyFields(req.body, ['nodeId', 'parentId', 'position']);
    const result = await moveNode({
      documentId,
      nodeId: requiredId(body.nodeId, 'nodeId'),
      parentId: requiredId(body.parentId, 'parentId'),
      position: position(body.position),
      baseVersion,
      actor: access.actor,
      claims,
      bus: deps.bus,
      ...(deps.hostRegistry === undefined ? {} : {hostRegistry: deps.hostRegistry}),
    });
    res.json({
      treeVersion: result.treeVersion,
      node: result.node,
      from: result.from,
      to: result.to,
    });
  }));
}
