import express, {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import {resolveScopeAccess} from '../auth.js';
import {HttpError} from '../types.js';
import {getTemplate, listTemplates} from './db.js';
import type {LocalizedText, TemplateRecord, TemplateScope} from './types.js';

/** A gallery card: enough metadata to preview and pin a version. */
export type TemplateSummary = {
  id: string;
  version: string;
  scope: TemplateScope;
  label: LocalizedText;
  requiredCount: number;
  optionalCount: number;
};

function asyncRoute(
  handler: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    handler(req, res, next).catch(next);
  };
}

function pathParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || value === '') {
    throw new HttpError(400, `Invalid ${name}`);
  }
  return value;
}

function summarize(record: TemplateRecord): TemplateSummary {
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

/**
 * Read-only template registry. Publishing stays on the service/ops path; the
 * HTTP surface can only list and inspect templates visible to the caller.
 */
export function mountTemplateRoutes(app: express.Express): void {
  app.get(
    '/api/templates',
    asyncRoute(async (req, res) => {
      const scope = await resolveScopeAccess(req);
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
