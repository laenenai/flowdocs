import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type {Hocuspocus} from '@hocuspocus/server';

import {createRateLimitMiddleware, createTokenBucket} from '../rate-limit.js';
import {brandTreeRouteHandler} from '../tree/route-coverage.js';
import {resolveScopeAccess} from '../auth.js';
import {validateBucketName} from '../scope.js';
import {HttpError} from '../types.js';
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
import {templateManifestHash} from './validate.js';
import type {
  LocalizedText,
  TemplateManifest,
  TemplateRecord,
  TemplateScope,
} from './types.js';
import type {TreeTemplateManifest} from './tree-manifest.js';

/** A gallery card: enough metadata to preview and pin a version. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  kind: 'tree';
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

function treePlacementCounts(
  manifest: TreeTemplateManifest,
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

function isTreeManifest(manifest: TemplateManifest): manifest is TreeTemplateManifest {
  return 'kind' in manifest && manifest.kind === 'tree';
}

function summarize(record: TemplateRecord): TemplateSummary {
  if (!isTreeManifest(record.manifest)) {
    throw new HttpError(500, 'Stored template is not a tree manifest');
  }
  return {
    id: record.templateId,
    version: record.version,
    scope: record.scope,
    label: record.label,
    kind: 'tree',
    ...treePlacementCounts(record.manifest),
  };
}

function requireTreeSource(source: string, format: 'json' | 'yaml'): TemplateManifest {
  const manifest = parseTemplateSource(source, format);
  if (!isTreeManifest(manifest)) {
    throw new HttpError(422, 'Only schema 1 kind tree templates are supported', 'TemplateInvalid');
  }
  return manifest;
}

/**
 * Template registry and authoring routes. Publishing is limited to
 * administrators and bucket-wide owners. Document review routes live on the
 * tree surface, never here.
 */
export function mountTemplateRoutes(
  app: express.Express,
  hocuspocus: Hocuspocus,
  options: {templateAuthoringRateLimit?: RequestHandler} = {},
): void {
  void hocuspocus;
  // A dedicated bucket per mount: authoring traffic cannot drain any other
  // limiter, and tests inject a no-op so the suite can never hit 429.
  const templateAuthoringRateLimit =
    options.templateAuthoringRateLimit ??
    createRateLimitMiddleware({
      bucket: createTokenBucket({capacity: 20, refillPerSecond: 2}),
    });
  const templateAuthoringLimiter: RequestHandler = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    templateAuthoringRateLimit(req, res, next);
  };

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
        manifest = requireTreeSource(request.source, request.format);
      } catch (error) {
        if (error instanceof HttpError) throw error;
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
        const manifest = requireTreeSource(source, format);
        res.json({valid: true, manifest, manifestHash: templateManifestHash(manifest)});
      } catch (error) {
        if (error instanceof HttpError) {
          res.json({valid: false, errors: [{path: '$', message: error.message}]});
          return;
        }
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
      if (record === null || !isTreeManifest(record.manifest)) {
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
