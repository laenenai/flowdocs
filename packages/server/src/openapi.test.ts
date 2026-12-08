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
      ['./api.ts', './flowdoc-routes.ts', './templates/routes.ts', './tree/authoring-routes.ts'].map((file) =>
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

  it('documents owner-only transactional authoring without authority-bearing body fields', async () => {
    const document = await readDocument();
    for (const [method, path] of [
      ['post', '/api/documents/{id}/tree/nodes'],
      ['patch', '/api/documents/{id}/tree/nodes/{nodeId}'],
      ['delete', '/api/documents/{id}/tree/nodes/{nodeId}'],
      ['post', '/api/documents/{id}/tree/move'],
    ] as const) {
      const pathParameters = (document.paths[path] as {parameters?: Array<{name?: string; in?: string; required?: boolean}>}).parameters;
      const operation = document.paths[path]?.[method] as {
        parameters?: Array<{name?: string; in?: string; required?: boolean}>;
        requestBody?: {required?: boolean; content?: Record<string, {schema?: {additionalProperties?: boolean; properties?: Record<string, unknown>}}>};
        responses?: Record<string, unknown>;
      } | undefined;
      expect(operation, path).toBeDefined();
      expect(operation?.responses?.['403'], path).toBeDefined();
      expect(operation?.responses?.['409'], path).toBeDefined();
      expect(operation?.responses?.['428'], path).toBeDefined();
      expect([...(pathParameters ?? []), ...(operation?.parameters ?? [])]).toEqual(expect.arrayContaining([
        {name: 'If-Match', in: 'header', required: true, schema: {type: 'string', pattern: '^\\"?tree-[0-9]+\\"?$'}},
      ]));
      const schema = operation?.requestBody?.content?.['application/json']?.schema;
      if (method === 'delete') {
        expect(operation?.requestBody?.required).toBe(false);
        continue;
      }
      expect(schema?.additionalProperties).toBe(false);
      expect(schema?.properties).not.toHaveProperty('acl');
      expect(schema?.properties).not.toHaveProperty('policy');
      expect(schema?.properties).not.toHaveProperty('content');
      expect(schema?.properties).not.toHaveProperty('role');
      expect(schema?.properties).not.toHaveProperty('removal');
    }
  });

  it('documents deterministic same-ID template preview and apply', async () => {
    const document = await readDocument();
    const preview = document.paths['/api/documents/{id}/tree/template/preview']?.post as {
      requestBody?: {content?: Record<string, {schema?: {required?: string[]; additionalProperties?: boolean}}>};
    } | undefined;
    const applyPath = document.paths['/api/documents/{id}/tree/template/apply'] as {
      parameters?: Array<{name?: string; required?: boolean}>;
      post?: unknown;
    };
    const apply = applyPath?.post as {
      parameters?: Array<{name?: string; required?: boolean}>;
      requestBody?: {content?: Record<string, {schema?: {required?: string[]; additionalProperties?: boolean}}>};
      responses?: Record<string, unknown>;
    } | undefined;
    expect(preview).toBeDefined();
    expect(preview?.requestBody?.content?.['application/json']?.schema).toMatchObject({
      required: ['templateVersion'], additionalProperties: false,
    });
    expect(apply).toBeDefined();
    expect([...(applyPath?.parameters ?? []), ...(apply?.parameters ?? [])]).toEqual(expect.arrayContaining([
      expect.objectContaining({name: 'If-Match', required: true}),
    ]));
    expect(apply?.requestBody?.content?.['application/json']?.schema).toMatchObject({
      required: ['templateVersion', 'planHash'], additionalProperties: false,
    });
    expect(apply?.responses?.['409']).toBeDefined();
    expect(apply?.responses?.['428']).toBeDefined();
  });

  it('documents owner-only migration grant preview and affirmative approval', async () => {
    const document = await readDocument();
    for (const action of ['preview', 'approve']) {
      const path = `/api/documents/{id}/tree/migration/grants/${action}`;
      const operation = document.paths[path]?.post as {
        requestBody?: {content?: Record<string, {schema?: {required?: string[]; properties?: Record<string, unknown>}}>};
        responses?: Record<string, unknown>;
      } | undefined;
      expect(operation, path).toBeDefined();
      expect(operation?.responses?.['403']).toBeDefined();
      expect(operation?.responses?.['503']).toBeDefined();
      if (action === 'preview') {
        expect(operation?.requestBody?.content?.['application/json']?.schema?.required).toEqual(['target']);
      } else {
        expect(operation?.requestBody?.content?.['application/json']?.schema).toMatchObject({
          required: ['target', 'diffHash', 'approve'],
          properties: {approve: {const: true}},
        });
      }
    }
  });

  it('documents the template registry, requirements, and review lifecycle', async () => {
    const document = await readDocument();
    for (const tag of ['Templates', 'Review']) {
      expect(
        document.tags.some((entry) => entry.name === tag),
        `missing tag ${tag}`,
      ).toBe(true);
    }

    for (const [method, path] of [
      ['get', '/api/templates'],
      ['get', '/api/templates/{id}/versions/{version}'],
      ['get', '/api/documents/{id}/requirements'],
      ['post', '/api/documents/{id}/blocks/{blockId}/approval'],
      ['post', '/api/documents/{id}/submit'],
      ['post', '/api/documents/{id}/accept'],
      ['post', '/api/documents/{id}/return'],
      ['post', '/api/documents/{id}/reopen'],
      ['post', '/api/documents/{id}/comments/{threadId}/blocking'],
    ] as const) {
      expect(
        document.paths[path]?.[method],
        `missing OpenAPI operation ${method.toUpperCase()} ${path}`,
      ).toBeDefined();
    }

    for (const schema of [
      'LocalizedText',
      'TemplateSummary',
      'TemplateManifest',
      'TemplateDetail',
      'RequirementsProjection',
      'Signoff',
      'StatusEvent',
    ]) {
      expect(document.components.schemas[schema], schema).toBeDefined();
    }

    type Operation = {
      requestBody?: {
        content?: Record<
          string,
          {schema?: {$ref?: string; properties?: Record<string, unknown>}}
        >;
      };
    };
    const bodyOf = (path: string, method: string) =>
      (document.paths[path]?.[method] as Operation | undefined)?.requestBody
        ?.content?.['application/json']?.schema;

    expect(bodyOf('/api/documents/{id}/blocks/{blockId}/approval', 'post')).toMatchObject({
      $ref: '#/components/schemas/ApproveBlockRequest',
    });
    expect(bodyOf('/api/documents/{id}/submit', 'post')).toMatchObject({
      $ref: '#/components/schemas/SubmitDocumentRequest',
    });
    expect(bodyOf('/api/documents/{id}/return', 'post')).toMatchObject({
      $ref: '#/components/schemas/ReturnDocumentRequest',
    });
    expect(bodyOf('/api/documents/{id}/reopen', 'post')).toMatchObject({
      $ref: '#/components/schemas/ReopenDocumentRequest',
    });
    expect(
      bodyOf('/api/documents/{id}/comments/{threadId}/blocking', 'post'),
    ).toMatchObject({
      $ref: '#/components/schemas/SetCommentBlockingRequest',
    });

    expect(
      document.components.schemas.ApproveBlockRequest,
    ).toMatchObject({
      required: ['decision', 'expectedDigest'],
      properties: {
        decision: {enum: ['approved', 'changes_requested']},
      },
    });
    expect(document.components.schemas.ReturnDocumentRequest).toMatchObject({
      required: ['expectedManifestDigest', 'reason'],
    });
    expect(document.components.schemas.ReopenDocumentRequest).toMatchObject({
      required: ['reason'],
    });
    expect(
      (
        document.components.schemas.CreateBucketDocumentRequest as {
          properties?: Record<string, unknown>;
        }
      ).properties,
    ).toMatchObject({
      templateId: expect.anything(),
      templateVersion: expect.anything(),
      locale: expect.anything(),
    });
  });
});
