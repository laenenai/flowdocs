import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type {Hocuspocus} from '@hocuspocus/server';

import {
  requireDocumentAccess,
  resolveScopeAccess,
} from '../auth.js';
import {setCommentBlocking} from '../comments-db.js';
import {createRateLimitMiddleware, createTokenBucket} from '../rate-limit.js';
import {brandTreeRouteHandler} from '../tree/route-coverage.js';
import {requireTreeContentCapability} from '../tree/content-access.js';
import {validateBucketName} from '../scope.js';
import {HttpError} from '../types.js';
import {requireBlockAccess, requireThreadAccess} from './access.js';
import {
  canPublishTemplates,
  parseTemplateSource,
  readPublishRequest,
  readSourceRequest,
  templateSourceError,
} from './authoring-http.js';
import {
  TemplateVersionConflict,
  TemplateVersionExists,
  getTemplate,
  listTemplates,
  publishTemplate,
} from './db.js';
import {setBlockLock, setLockHocuspocus} from './lock.js';
import {getRequirements} from './requirements.js';
import {restoreDocumentBlock} from './restore.js';
import {
  acceptDocument,
  recordBlockDecision,
  reopenDocument,
  returnDocument,
  setReviewHocuspocus,
  submitDocument,
} from './reviews.js';
import {templateManifestHash} from './validate.js';
import type {
  LocalizedText,
  SignoffDecision,
  TemplateManifest,
  TemplateRecord,
  TemplateScope,
} from './types.js';

/** A gallery card: enough metadata to preview and pin a version. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  /** Omitted for documents so schema-1/2 responses stay byte-compatible. */
  kind?: 'tree';
  requiredCount: number;
  optionalCount: number;
};

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return brandTreeRouteHandler((req, res, next) => {
    handler(req, res, next).catch(next);
  });
}

function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value === '') {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return value;
}

function commentThreadId(req: Request): string {
  const value = pathParam(req, 'threadId');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new HttpError(400, 'Invalid threadId');
  }
  return value;
}

function treePlacementCounts(
  manifest: Extract<TemplateManifest, {schema: 3}>,
): {requiredCount: number; optionalCount: number} {
  let requiredCount = 0;
  let optionalCount = 0;
  const pending = [manifest.tree.root];
  while (pending.length > 0) {
    const placement = pending.pop()!;
    const presence =
      placement.authoring?.presence ??
      manifest.sectionTypes[placement.type]?.authoring?.presence ??
      manifest.authoring.presence;
    if (presence === 'required') requiredCount += 1;
    else optionalCount += 1;
    pending.push(...placement.children);
  }
  return {requiredCount, optionalCount};
}

function summarize(record: TemplateRecord): TemplateSummary {
  if (record.manifest.schema === 3) {
    return {
      id: record.templateId,
      version: record.version,
      scope: record.scope,
      label: record.label,
      kind: 'tree',
      ...treePlacementCounts(record.manifest),
    };
  }
  const requiredCount = record.manifest.blocks.filter(
    (block) => block.required,
  ).length;
  return {
    id: record.templateId,
    version: record.version,
    scope: record.scope,
    label: record.label,
    requiredCount,
    optionalCount: record.manifest.blocks.length - requiredCount,
  };
}

function bodyRecord(req: Request): Record<string, unknown> {
  const body: unknown = req.body;
  return typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)
    : {};
}

function requiredBodyString(
  req: Request,
  name: string,
  code: string,
): string {
  const value = bodyRecord(req)[name];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HttpError(422, `${name} is required`, code);
  }
  return value;
}

function optionalReason(req: Request): string | undefined {
  const value = bodyRecord(req).reason;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new HttpError(422, 'reason must be a string', 'ReasonRequired');
  }
  return value;
}

function blockDecision(req: Request): SignoffDecision {
  const value = bodyRecord(req).decision;
  if (value !== 'approved' && value !== 'changes_requested') {
    throw new HttpError(
      422,
      'decision must be approved or changes_requested',
      'InvalidDecision',
    );
  }
  return value;
}

/**
 * Template registry and authoring routes plus the document review lifecycle.
 * Publishing is limited to administrators and bucket-wide owners; document
 * actions continue to enforce their own access checks.
 */
export function mountTemplateRoutes(
  app: express.Express,
  hocuspocus: Hocuspocus,
  options: {templateAuthoringRateLimit?: RequestHandler} = {},
): void {
  setReviewHocuspocus(hocuspocus);
  setLockHocuspocus(hocuspocus);
  // A dedicated bucket per mount: authoring traffic cannot drain any other
  // limiter, and tests inject a no-op so the suite can never hit 429.
  const templateAuthoringRateLimit =
    options.templateAuthoringRateLimit ??
    createRateLimitMiddleware({
      bucket: createTokenBucket({capacity: 20, refillPerSecond: 2}),
    });
  const templateAuthoringLimiter: RequestHandler = (req, res, next) => {
    // Set this before the limiter so 429s are non-cacheable too.
    res.setHeader('Cache-Control', 'no-store');
    templateAuthoringRateLimit(req, res, next);
  };
  app.get(
    '/api/documents/:id/requirements',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const claims = await requireDocumentAccess(req, documentId, 'read');
      const projection = await getRequirements({
        documentId,
        hocuspocus,
        actor: claims.actor,
        claims,
      });
      res.json(projection);
    }),
  );

  app.post(
    '/api/documents/:id/blocks/:blockId/lock',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const blockId = pathParam(req, 'blockId');
      const claims = await requireDocumentAccess(req, documentId, 'read');
      await requireTreeContentCapability(req, claims, documentId, 'write');
      const locked = bodyRecord(req).locked;
      if (typeof locked !== 'boolean') {
        throw new HttpError(
          422,
          'locked must be a boolean',
          'InvalidLock',
        );
      }
      const result = await setBlockLock({
        documentId,
        blockId,
        locked,
        actor: claims.actor,
        reason: optionalReason(req),
        claims,
      });
      res.json(result);
    }),
  );

  app.post(
    '/api/documents/:id/blocks/:blockId/approval',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const blockId = pathParam(req, 'blockId');
      const claims = await requireDocumentAccess(req, documentId, 'read');
      await requireTreeContentCapability(req, claims, documentId, 'review');
      const signoff = await recordBlockDecision({
        documentId,
        blockId,
        decision: blockDecision(req),
        expectedDigest: requiredBodyString(
          req,
          'expectedDigest',
          'DigestRequired',
        ),
        actor: claims.actor,
        claims,
        reason: optionalReason(req),
      });
      res.json(signoff);
    }),
  );

  app.post(
    '/api/documents/:id/blocks/:blockId/restore',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const blockId = pathParam(req, 'blockId');
      const access = await requireBlockAccess(
        req,
        hocuspocus,
        documentId,
        blockId,
        'write',
      );
      const restored = await restoreDocumentBlock({
        documentId,
        blockId,
        hocuspocus,
        actor: access.claims.actor,
      });
      res.json(restored);
    }),
  );

  app.post(
    '/api/documents/:id/submit',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const claims = await requireDocumentAccess(req, documentId, 'write');
      const event = await submitDocument({
        documentId,
        expectedManifestDigest: requiredBodyString(
          req,
          'expectedManifestDigest',
          'DigestRequired',
        ),
        actor: claims.actor,
        claims,
      });
      res.json(event);
    }),
  );

  app.post(
    '/api/documents/:id/accept',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const claims = await requireDocumentAccess(req, documentId, 'review');
      const event = await acceptDocument({
        documentId,
        expectedManifestDigest: requiredBodyString(
          req,
          'expectedManifestDigest',
          'DigestRequired',
        ),
        actor: claims.actor,
        reason: optionalReason(req),
        claims,
      });
      res.json(event);
    }),
  );

  app.post(
    '/api/documents/:id/return',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const claims = await requireDocumentAccess(req, documentId, 'review');
      const event = await returnDocument({
        documentId,
        expectedManifestDigest: requiredBodyString(
          req,
          'expectedManifestDigest',
          'DigestRequired',
        ),
        actor: claims.actor,
        reason: optionalReason(req) ?? '',
        claims,
      });
      res.json(event);
    }),
  );

  app.post(
    '/api/documents/:id/reopen',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const claims = await requireDocumentAccess(req, documentId, 'review');
      const event = await reopenDocument({
        documentId,
        actor: claims.actor,
        reason: optionalReason(req) ?? '',
        claims,
      });
      res.json(event);
    }),
  );

  app.post(
    '/api/documents/:id/comments/:threadId/blocking',
    asyncRoute(async (req, res) => {
      const documentId = pathParam(req, 'id');
      const threadId = commentThreadId(req);
      // Blocking is a review assertion, not an approval: the document author
      // may hold review here even though self-approval stays forbidden. The
      // thread's block scopes the decision when it has one.
      const access = await requireThreadAccess(
        req,
        hocuspocus,
        documentId,
        threadId,
        'review',
      );
      const claims = access.claims;
      const blocking = bodyRecord(req).blocking;
      if (typeof blocking !== 'boolean') {
        throw new HttpError(
          422,
          'blocking must be a boolean',
          'InvalidBlocking',
        );
      }
      const thread = await setCommentBlocking({
        documentId,
        threadId,
        blocking,
        actor: claims.actor,
        reason: optionalReason(req),
        claims,
      });
      if (!thread) {
        throw new HttpError(404, 'Comment thread not found');
      }
      res.json({thread});
    }),
  );

  app.post(
    '/api/templates',
    templateAuthoringLimiter,
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const request = readPublishRequest(req);
      const scope = await resolveScopeAccess(
        req,
        request.scope === 'bucket' ? request.bucket ?? undefined : undefined,
      );
      if (!canPublishTemplates(scope, {scope: request.scope, bucket: request.bucket})) {
        throw new HttpError(
          403,
          'Publishing templates requires the service token or a bucket-wide owner grant',
          'TemplatePublishForbidden',
        );
      }
      let manifest: TemplateManifest;
      try {
        manifest = parseTemplateSource(request.source, request.format);
      } catch (error) {
        const detail = templateSourceError(error);
        if (detail === null) throw error;
        throw new HttpError(422, detail.message, 'TemplateInvalid', {errors: [detail]});
      }
      try {
        const record = await publishTemplate({
          manifest,
          scope: request.scope,
          bucket: request.bucket,
          createdBy: scope.actor.id,
        });
        res.status(201).json({
          templateId: record.templateId,
          version: record.version,
          scope: record.scope,
          bucket: record.bucket,
          status: record.status,
          label: record.label,
          manifestHash: record.manifestHash,
          schemaVersion: record.schemaVersion,
        });
      } catch (error) {
        if (error instanceof TemplateVersionExists) {
          throw new HttpError(409, error.message, 'TemplateVersionExists');
        }
        if (error instanceof TemplateVersionConflict) {
          throw new HttpError(409, error.message, 'TemplateVersionConflict');
        }
        throw error;
      }
    }),
  );

  app.post(
    '/api/templates/validate',
    templateAuthoringLimiter,
    asyncRoute(async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      await resolveScopeAccess(req);
      const {source, format} = readSourceRequest(req);
      try {
        const manifest = parseTemplateSource(source, format);
        res.json({valid: true, manifest, manifestHash: templateManifestHash(manifest)});
      } catch (error) {
        const detail = templateSourceError(error);
        if (detail === null) throw error;
        res.json({valid: false, errors: [detail]});
      }
    }),
  );

  app.get(
    '/api/templates',
    asyncRoute(async (req, res) => {
      const requested =
        req.query.bucket === undefined
          ? undefined
          : validateBucketName(req.query.bucket);
      // Scope/admin callers may name a bucket; an ordinary token naming a
      // different bucket is rejected by resolveScopeAccess.
      const scope = await resolveScopeAccess(req, requested);
      const records = await listTemplates({bucket: scope.bucket});
      res.json({templates: records.map(summarize)});
    }),
  );

  app.get(
    '/api/templates/:id/versions/:version',
    asyncRoute(async (req, res) => {
      const scope = await resolveScopeAccess(req);
      const templateId = pathParam(req, 'id');
      const version = pathParam(req, 'version');
      const record = await getTemplate(templateId, version, {
        bucket: scope.bucket,
      });
      if (record === null) {
        throw new HttpError(404, 'Template not found', 'TemplateNotFound');
      }
      res.json({
        templateId: record.templateId,
        version: record.version,
        scope: record.scope,
        label: record.label,
        manifest: record.manifest,
      });
    }),
  );
}
