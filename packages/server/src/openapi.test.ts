import {readFile} from 'node:fs/promises';

import {describe, expect, it} from 'vitest';

type OpenApiDocument = {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
  components: {schemas: Record<string, unknown>};
  tags: Array<{name: string}>;
};

function openApiPath(expressPath: string): string {
  return expressPath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

async function readDocument(): Promise<OpenApiDocument> {
  return JSON.parse(
    await readFile(new URL('../../../docs/openapi.json', import.meta.url), 'utf8'),
  ) as OpenApiDocument;
}

describe('OpenAPI document', () => {
  it('documents every /api route exposed by app and router registration', async () => {
    const document = await readDocument();
    expect(document.openapi).toBe('3.1.0');

    const sources = await Promise.all(
      ['./api.ts', './flowdoc-routes.ts'].map((file) =>
        readFile(new URL(file, import.meta.url), 'utf8'),
      ),
    );
    const routes = sources.flatMap((source) =>
      [...source.matchAll(
        /(?:app|router)\.(get|post|put|patch|delete)\(\s*'(\/api\/[^']*)'/g,
      )].map((match) => ({
        method: match[1]!.toLowerCase(),
        path: openApiPath(match[2]!),
      })),
    );

    expect(routes.length).toBeGreaterThan(20);
    for (const route of routes) {
      expect(
        document.paths[route.path]?.[route.method],
        `missing OpenAPI operation ${route.method.toUpperCase()} ${route.path}`,
      ).toBeDefined();
    }
  });

  it('documents FlowDoc binary export, multipart import, and response schemas', async () => {
    const document = await readDocument();
    expect(document.tags.some((tag) => tag.name === 'FlowDoc')).toBe(true);
    for (const schema of [
      'FlowdocManifestSummary',
      'FlowdocImportResponse',
      'FlowdocTransferError',
    ]) {
      expect(document.components.schemas[schema], schema).toBeDefined();
    }

    const exportOperation = document.paths['/api/documents/{id}/export']?.get as {
      parameters?: Array<{name?: string}>;
      responses?: Record<string, {content?: Record<string, {schema?: {format?: string}}>}>;
    };
    expect(exportOperation.parameters?.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(['profile', 'includeHistory']),
    );
    expect(
      exportOperation.responses?.['200']?.content?.['application/zip']?.schema?.format,
    ).toBe('binary');

    const importOperation = document.paths[
      '/api/buckets/{bucket}/documents/import'
    ]?.post as {
      parameters?: Array<{name?: string}>;
      requestBody?: {content?: Record<string, {schema?: {properties?: Record<string, unknown>}}>};
      responses?: Record<string, {content?: Record<string, {schema?: {$ref?: string}}>}>;
    };
    expect(importOperation.parameters?.map((parameter) => parameter.name)).toEqual(
      expect.arrayContaining(['Idempotency-Key', 'X-Request-Id']),
    );
    const multipart =
      importOperation.requestBody?.content?.['multipart/form-data']?.schema?.properties;
    expect(multipart).toMatchObject({
      file: {format: 'binary', type: 'string'},
    });
    expect(multipart).toEqual(
      expect.objectContaining({
        includeHistory: expect.anything(),
        key: expect.anything(),
        mode: expect.anything(),
        title: expect.anything(),
      }),
    );
    expect(
      importOperation.responses?.['201']?.content?.['application/json']?.schema?.$ref,
    ).toBe('#/components/schemas/FlowdocImportResponse');
  });
});
