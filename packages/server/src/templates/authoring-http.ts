import type {Request} from 'express';

import type {RequestScope} from '../auth.js';
import {validateBucketName} from '../scope.js';
import {HttpError} from '../types.js';
import {loadTemplateSource} from './authoring.js';
import {TemplateValidationError} from './types.js';
import type {TemplateScope} from './types.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import {parseTreeTemplateManifest} from './tree-manifest.js';

/** Raw authored source is capped so one request cannot buffer unbounded input. */
export const TEMPLATE_SOURCE_MAX_BYTES = 256 * 1024;

export type TemplateSourceFormat = 'yaml' | 'json';

export type TemplateSourceRequest = {
  source: string;
  format: TemplateSourceFormat;
};

export type TemplatePublishRequest = TemplateSourceRequest & {
  scope: TemplateScope;
  bucket: string | null;
};

export type TemplateSourceError = {path: string; message: string};

/**
 * Read and bound an authoring request body before anything parses it.
 *
 * The source is returned verbatim — only the emptiness check trims — so
 * YAML indentation survives to the parser. Anything malformed is a 422
 * about the request itself, never a lint result.
 */
export function readSourceRequest(req: Request): TemplateSourceRequest {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(422, 'request body must be a JSON object', 'InvalidBody');
  }
  const record = body as Record<string, unknown>;
  const source = record.source;
  if (typeof source !== 'string' || source.trim() === '') {
    throw new HttpError(422, 'source is required', 'SourceRequired');
  }
  const format = record.format;
  if (format !== 'yaml' && format !== 'json') {
    throw new HttpError(422, 'format must be "yaml" or "json"', 'InvalidSourceFormat');
  }
  if (Buffer.byteLength(source, 'utf8') > TEMPLATE_SOURCE_MAX_BYTES) {
    throw new HttpError(
      422,
      `source must be at most 256 KiB (${TEMPLATE_SOURCE_MAX_BYTES} UTF-8 bytes)`,
      'SourceTooLarge',
    );
  }
  return {source, format};
}

export function readPublishRequest(req: Request): TemplatePublishRequest {
  const source = readSourceRequest(req);
  const record = req.body as Record<string, unknown>;
  const scope = record.scope;
  if (scope !== 'bucket' && scope !== 'deployment') {
    throw new HttpError(
      422,
      'scope must be "bucket" or "deployment"',
      'InvalidTemplateScope',
    );
  }
  if (scope === 'bucket') {
    const bucket = record.bucket;
    if (bucket === undefined || bucket === null || (typeof bucket === 'string' && bucket.trim() === '')) {
      throw new HttpError(422, 'bucket is required for bucket scope', 'TemplateBucketRequired');
    }
    return {...source, scope, bucket: validateBucketName(bucket)};
  }
  if (record.bucket !== undefined) {
    throw new HttpError(
      422,
      'bucket must be absent for deployment scope',
      'InvalidTemplateBucket',
    );
  }
  return {...source, scope, bucket: null};
}

export function canPublishTemplates(
  scope: RequestScope,
  target: {scope: TemplateScope; bucket: string | null},
): boolean {
  return (
    scope.admin ||
    (target.scope === 'bucket' &&
      scope.role === 'owner' &&
      scope.prefix === '' &&
      scope.documentId === undefined &&
      target.bucket === scope.bucket)
  );
}

/**
 * Parse authored source into a normalized manifest using the publish path —
 * `loadTemplateSource` then `parseTemplateManifest` — so what the editor
 * validates is exactly what publishing would accept.
 */
export function parseTemplateSource(
  source: string,
  format: TemplateSourceFormat,
): TreeTemplateManifest {
  const filename = format === 'json' ? 'template.json' : 'template.yaml';
  return parseTreeTemplateManifest(loadTemplateSource(source, filename));
}

/**
 * Convert a manifest validation failure into an author-facing detail, or
 * `null` when the error is not about the source (the route rethrows those).
 */
export function templateSourceError(error: unknown): TemplateSourceError | null {
  if (!(error instanceof TemplateValidationError)) {
    return null;
  }
  const prefix = `${error.path}: `;
  const message = error.message.startsWith(prefix)
    ? error.message.slice(prefix.length)
    : error.message;
  return {path: error.path, message};
}
