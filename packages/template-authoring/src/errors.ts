import type {TemplateSourceError} from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The `{path, message}` pairs the server attaches to a rejected publish under
 * `details.errors`; malformed entries are dropped rather than rendered.
 */
function readSourceErrors(body: unknown): TemplateSourceError[] {
  if (!isRecord(body) || !isRecord(body.details)) return [];
  const errors = body.details.errors;
  if (!Array.isArray(errors)) return [];
  const result: TemplateSourceError[] = [];
  for (const entry of errors) {
    if (!isRecord(entry)) continue;
    if (typeof entry.path !== 'string' || typeof entry.message !== 'string') continue;
    result.push({path: entry.path, message: entry.message});
  }
  return result;
}

function defaultMessage(status: number, body: unknown): string {
  if (isRecord(body) && typeof body.error === 'string' && body.error !== '') {
    return body.error;
  }
  return `Template authoring request failed (HTTP ${status})`;
}

/**
 * A non-2xx response from the template registry routes.
 *
 * `code` and `errors` are extracted from the standard `{error, code, details}`
 * envelope so callers can branch on registry codes (409 conflict classes,
 * `TemplateInvalid`) without re-reading the raw body. Transport failures use
 * status `0` and carry the failure as the message.
 */
export class TemplateAuthoringHttpError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly body: unknown;
  readonly errors: TemplateSourceError[];

  constructor(status: number, body: unknown, message?: string) {
    super(message ?? defaultMessage(status, body));
    this.name = 'TemplateAuthoringHttpError';
    this.status = status;
    this.code = isRecord(body) && typeof body.code === 'string' ? body.code : null;
    this.body = body;
    this.errors = readSourceErrors(body);
  }
}
