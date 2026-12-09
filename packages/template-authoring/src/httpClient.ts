import {TemplateAuthoringHttpError} from './errors.js';
import {authoringBody, validateBody} from './model.js';
import type {
  BucketSummary,
  PublishedTemplate,
  TemplateAuthoringClient,
  TemplateDetail,
  TemplateSummary,
  TemplateValidationResult,
} from './types.js';

/**
 * Wiring for the fetch-based client. Every field is optional so the client
 * works out of the box against a same-origin app, and every field exists so
 * embedders (and tests) can take full control of the transport: `baseUrl` for
 * a separate API host, `headers()` for auth, `credentials` for cookie
 * sessions, and `fetch` for the transport itself.
 */
export type HttpTemplateAuthoringOptions = {
  baseUrl?: string;
  headers?: () => Record<string, string>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
};

type RequestInitLike = {
  method: string;
  body?: string;
};

/**
 * A `TemplateAuthoringClient` over the template registry routes
 * (`GET /api/buckets`, `GET/POST /api/templates`,
 * `GET /api/templates/:id/versions/:version`, `POST /api/templates/validate`).
 *
 * Validation failures ({valid: false}) are results, not errors: only
 * non-2xx responses and transport failures throw, always as
 * `TemplateAuthoringHttpError` (transport failures with status `0`).
 */
export function createHttpTemplateAuthoringClient(
  options: HttpTemplateAuthoringOptions = {},
): TemplateAuthoringClient {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const customHeaders = options.headers;
  const credentials = options.credentials ?? 'same-origin';

  async function requestJson<T>(path: string, init: RequestInitLike): Promise<T> {
    const headers = new Headers(customHeaders?.());
    if (init.body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? {body: init.body} : {}),
        credentials,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TemplateAuthoringHttpError(0, undefined, message);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TemplateAuthoringHttpError(0, undefined, message);
    }
    let body: unknown;
    if (text === '') {
      if (response.ok) {
        throw new TemplateAuthoringHttpError(
          0,
          undefined,
          'Template authoring success response had an empty JSON body',
        );
      }
    } else {
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new TemplateAuthoringHttpError(
            0,
            undefined,
            'Template authoring success response contained malformed JSON',
          );
        }
        body = text;
      }
    }
    if (!response.ok) {
      throw new TemplateAuthoringHttpError(response.status, body);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      throw new TemplateAuthoringHttpError(
        0,
        undefined,
        'Template authoring success response JSON must be a plain object',
      );
    }
    return body as T;
  }

  return {
    async listBuckets(): Promise<BucketSummary[]> {
      const body = await requestJson<{buckets?: BucketSummary[]}>('/api/buckets', {method: 'GET'});
      return Array.isArray(body.buckets) ? body.buckets : [];
    },
    async listTemplates(bucket?: string): Promise<TemplateSummary[]> {
      const query = typeof bucket === 'string' && bucket !== ''
        ? `?bucket=${encodeURIComponent(bucket)}`
        : '';
      const body = await requestJson<{templates?: TemplateSummary[]}>(`/api/templates${query}`, {method: 'GET'});
      return Array.isArray(body.templates) ? body.templates : [];
    },
    async getTemplate(id: string, version: string): Promise<TemplateDetail> {
      return requestJson<TemplateDetail>(
        `/api/templates/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
        {method: 'GET'},
      );
    },
    async validateTemplateSource(input: {source: string; format: 'yaml' | 'json'}): Promise<TemplateValidationResult> {
      return requestJson<TemplateValidationResult>('/api/templates/validate', {
        method: 'POST',
        body: JSON.stringify(validateBody(input)),
      });
    },
    async publishTemplateSource(input: {
      source: string;
      format: 'yaml' | 'json';
      scope: 'bucket' | 'deployment';
      bucket?: string;
    }): Promise<PublishedTemplate> {
      return requestJson<PublishedTemplate>('/api/templates', {
        method: 'POST',
        body: JSON.stringify(authoringBody(input)),
      });
    },
  };
}
