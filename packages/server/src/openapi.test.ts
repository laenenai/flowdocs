import {readFile} from 'node:fs/promises';

import {describe, expect, it} from 'vitest';

import {issueOpaqueSubscriptionCursor} from './tree/recipient-events.js';
import {DEFAULT_HEARTBEAT_MS} from './comment-event-stream.js';

type OpenApiDocument = {
  openapi: string;
  info: {description: string};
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
      [
        './api.ts',
        './comment-event-stream.ts',
        './templates/routes.ts',
        './tree/routes.ts',
        './tree/authoring-routes.ts',
        './tree/review-routes.ts',
        './tree/event-stream.ts',
        './tree/privacy-routes.ts',
      ].map((file) => readFile(new URL(file, import.meta.url), 'utf8')),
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

  it('resolves every local $ref in the document', async () => {
    const document = await readDocument();

    function resolvePointer(pointer: string): unknown {
      if (!pointer.startsWith('#/')) return undefined;
      let current: unknown = document;
      for (const token of pointer.slice(2).split('/')) {
        const key = token.replace(/~1/g, '/').replace(/~0/g, '~');
        if (
          current === null ||
          typeof current !== 'object' ||
          !(key in (current as Record<string, unknown>))
        ) {
          return undefined;
        }
        current = (current as Record<string, unknown>)[key];
      }
      return current;
    }

    const unresolved = new Set<string>();
    const seen = new Set<string>();
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (value === null || typeof value !== 'object') return;
      const record = value as Record<string, unknown>;
      const ref = record.$ref;
      if (typeof ref === 'string' && ref.startsWith('#/')) {
        if (seen.has(ref)) return;
        seen.add(ref);
        const target = resolvePointer(ref);
        if (target === undefined) {
          unresolved.add(ref);
          return;
        }
        visit(target);
        return;
      }
      for (const nested of Object.values(record)) visit(nested);
    };
    visit(document);

    expect([...unresolved]).toEqual([]);
  });

  it('documents the mounted SSE event stream', async () => {
    const document = await readDocument();
    const operation = document.paths['/api/events']?.get as
      | {
          security?: Array<Record<string, unknown>>;
          parameters?: Array<{
            name?: string;
            in?: string;
            required?: boolean;
          }>;
          responses?: Record<
            string,
            {content?: Record<string, unknown>}
          >;
        }
      | undefined;

    expect(operation, 'GET /api/events').toBeDefined();
    expect(operation?.security).toEqual([{bearerAuth: []}]);
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({name: 'documents', in: 'query', required: true}),
        expect.objectContaining({name: 'afterEventSeq', in: 'query'}),
        expect.objectContaining({name: 'Last-Event-ID', in: 'header'}),
      ]),
    );
    expect(
      operation?.responses?.['200']?.content,
    ).toHaveProperty('text/event-stream');
    for (const status of ['400', '401', '403']) {
      expect(operation?.responses?.[status], status).toBeDefined();
    }
  });

  it('documents the comments SSE event stream', async () => {
    const document = await readDocument();
    const operation = document.paths[
      '/api/documents/{id}/comments/events'
    ]?.get as
      | {
          description?: string;
          security?: Array<Record<string, unknown>>;
          responses?: Record<
            string,
            {content?: Record<string, unknown>}
          >;
        }
      | undefined;

    expect(
      operation,
      'GET /api/documents/{id}/comments/events',
    ).toBeDefined();
    expect(operation?.security).toEqual([{bearerAuth: []}]);
    expect(
      operation?.responses?.['200']?.content,
    ).toHaveProperty('text/event-stream');
    for (const status of ['400', '401', '403', '404']) {
      expect(operation?.responses?.[status], status).toBeDefined();
    }
    // The heartbeat prose must track the implementation constant, so a
    // default change fails here until the spec follows it.
    expect(operation?.description).toContain(
      `every ${DEFAULT_HEARTBEAT_MS / 1000} seconds`,
    );

    const event = document.components.schemas.CommentEvent as {
      required?: string[];
      properties?: Record<string, {type?: string; enum?: string[]}>;
    };
    expect(event, 'CommentEvent schema').toBeDefined();
    expect(event.required).toEqual(['documentId', 'threadId', 'kind', 'at']);
    expect(event.properties?.kind?.enum).toEqual([
      'created',
      'updated',
      'deleted',
    ]);
    // Identifier-only (plan ruling R1): the wire event never carries a body
    // or an author; listeners refetch through the comments API.
    expect(event.properties).not.toHaveProperty('body');
    expect(event.properties).not.toHaveProperty('author');
  });

  it('accepts server-issued opaque section cursors for the SSE resume parameters', async () => {
    const document = await readDocument();
    const operation = document.paths['/api/events']?.get as
      | {
          parameters?: Array<{
            name?: string;
            schema?: {type?: string; format?: string; pattern?: string};
            description?: string;
          }>;
        }
      | undefined;

    const cursor = issueOpaqueSubscriptionCursor({
      subscriptionId: 'subscription',
      eventSeq: 7,
      expiresAt: Date.now() + 60_000,
    });

    // A section-scoped cursor is base64url, so the old ^\d+$ pattern rejected it.
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toMatch(/^\d+$/);

    for (const name of ['afterEventSeq', 'Last-Event-ID']) {
      const parameter = operation?.parameters?.find(
        (candidate) => candidate.name === name,
      );
      expect(parameter, name).toBeDefined();
      const schema = parameter!.schema ?? {};
      expect(schema.type, name).toBe('string');
      expect(schema.pattern, name).toBeTruthy();
      expect(schema.pattern, name).not.toBe('^\\d+$');
      expect(
        new RegExp(schema.pattern!).test(cursor),
        `${name} pattern ${schema.pattern} must accept the issued cursor`,
      ).toBe(true);
      expect(parameter!.description ?? '', name).toMatch(/opaque/i);
    }
  });

  it('documents section submit with exactly the route body', async () => {
    const document = await readDocument();
    const operation = document.paths[
      '/api/documents/{id}/tree/sections/{nodeId}/submit'
    ]?.post as
      | {
          requestBody?: {
            content?: Record<
              string,
              {
                schema?: {
                  type?: string;
                  additionalProperties?: boolean;
                  required?: string[];
                  properties?: Record<string, unknown>;
                };
              }
            >;
          };
        }
      | undefined;

    const schema =
      operation?.requestBody?.content?.['application/json']?.schema;
    expect(schema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['expectedDigest'],
      properties: {
        expectedDigest: {
          type: 'string',
          minLength: 1,
          description:
            'The submission digest returned by get_tree_requirements.',
        },
      },
    });
  });

  it('describes JWT access with canonical treeGrants semantics', async () => {
    const document = await readDocument();
    const scheme = (
      document as unknown as {
        components: {
          securitySchemes: Record<string, {description?: string}>;
        };
      }
    ).components.securitySchemes.bearerAuth;
    const description = scheme?.description ?? '';

    expect(description).toContain('treeGrants');
    expect(description).toContain('tree-wide');
    expect(description).toContain('document');
    expect(description).toContain('section');
    expect(description).not.toContain('templateRoles');
    expect(description).not.toMatch(/schema[- ]?2/i);
    expect(description).not.toContain('role inference');
  });

  it('limits the global JWT statement to data routes and lists operational exceptions', async () => {
    const document = await readDocument();
    expect(document.info.description).toContain('Application data and document routes require a verified JWT');
    expect(document.info.description).not.toContain('Every request must carry a verified JWT');
    for (const exception of ['/api/health', '/api/ready', '/metrics', '/openapi.json', '/docs']) {
      expect(document.info.description).toContain(exception);
    }
  });

  it('documents tree requirements, section review, locks, tree review, and metadata', async () => {
    const document = await readDocument();
    for (const [method, path] of [
      ['get', '/api/documents/{id}/tree/metadata'],
      ['get', '/api/documents/{id}/tree/requirements'],
      ['post', '/api/documents/{id}/tree/sections/{nodeId}/submit'],
      ['post', '/api/documents/{id}/tree/sections/{nodeId}/accept'],
      ['post', '/api/documents/{id}/tree/sections/{nodeId}/return'],
      ['post', '/api/documents/{id}/tree/sections/{nodeId}/reopen'],
      ['post', '/api/documents/{id}/tree/sections/{nodeId}/blocks/{blockId}/lock'],
      ['post', '/api/documents/{id}/tree/accept'],
      ['post', '/api/documents/{id}/tree/return'],
      ['post', '/api/documents/{id}/tree/reopen'],
    ] as const) {
      expect(document.paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }

    for (const schema of [
      'TreeRequirements',
      'TreeSectionRequirement',
      'TreeRequirementBlock',
      'TreeSignoff',
      'TreeReviewEvent',
      'TreeTemplateManifest',
      'TreeSectionType',
    ]) {
      expect(document.components.schemas[schema], schema).toBeDefined();
    }

    type Operation = {
      parameters?: Array<{name?: string}>;
      requestBody?: {
        content?: Record<string, {schema?: {required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown>}}>;
      };
      responses?: Record<string, unknown>;
    };
    const operation = (path: string, method: string) =>
      document.paths[path]?.[method] as Operation | undefined;

    expect(
      operation('/api/documents/{id}/tree/requirements', 'get')?.responses?.['200'],
    ).toBeDefined();
    expect(operation('/api/documents/{id}/tree/metadata', 'get')?.responses?.['200']).toBeDefined();

    for (const action of ['submit', 'accept', 'return']) {
      const body = operation(
        `/api/documents/{id}/tree/sections/{nodeId}/${action}`,
        'post',
      )?.requestBody?.content?.['application/json']?.schema;
      expect(body?.required, action).toContain('expectedDigest');
      if (action === 'return') expect(body?.required, action).toContain('reason');
    }
    expect(
      operation('/api/documents/{id}/tree/sections/{nodeId}/reopen', 'post')
        ?.requestBody?.content?.['application/json']?.schema?.required,
    ).toEqual(['reason']);
    expect(
      operation(
        '/api/documents/{id}/tree/sections/{nodeId}/blocks/{blockId}/lock',
        'post',
      )?.requestBody?.content?.['application/json']?.schema?.required,
    ).toEqual(['locked']);
    expect(
      operation('/api/documents/{id}/tree/return', 'post')
        ?.requestBody?.content?.['application/json']?.schema?.required,
    ).toEqual(['nodeIds', 'reason']);

    for (const [path, method] of [
      ['/api/documents/{id}/tree/sections/{nodeId}/accept', 'post'],
      ['/api/documents/{id}/tree/return', 'post'],
    ] as const) {
      const responses = operation(path, method)?.responses;
      expect(responses?.['403'], path).toBeDefined();
      expect(responses?.['409'], path).toBeDefined();
      expect(responses?.['422'], path).toBeDefined();
    }
  });

  it('removes the document review and public archive surface', async () => {
    const document = await readDocument();
    for (const path of [
      '/api/documents/{id}/requirements',
      '/api/documents/{id}/blocks/{blockId}/lock',
      '/api/documents/{id}/blocks/{blockId}/approval',
      '/api/documents/{id}/blocks/{blockId}/restore',
      '/api/documents/{id}/submit',
      '/api/documents/{id}/accept',
      '/api/documents/{id}/return',
      '/api/documents/{id}/reopen',
      '/api/documents/{id}/comments/{threadId}/blocking',
      '/api/documents/{id}/export',
      '/api/buckets/{bucket}/documents/import',
    ]) {
      expect(document.paths[path], path).toBeUndefined();
    }
    for (const schema of [
      'FlowdocManifestSummary',
      'FlowdocImportResponse',
      'FlowdocTransferError',
      'RequirementsProjection',
      'RequirementBlock',
      'RequirementSection',
      'ApproveBlockRequest',
      'SubmitDocumentRequest',
      'AcceptDocumentRequest',
      'ReturnDocumentRequest',
      'ReopenDocumentRequest',
      'SetCommentBlockingRequest',
      'SetBlockLockRequest',
      'BlockLockResult',
    ]) {
      expect(document.components.schemas[schema], schema).toBeUndefined();
    }
  });

  it('documents schema-1 tree template manifests without legacy shapes', async () => {
    const document = await readDocument();
    const manifest = document.components.schemas.TreeTemplateManifest as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(manifest.properties).toMatchObject({
      schema: {const: 1},
      kind: {const: 'tree'},
    });
    expect(manifest.required).toEqual(expect.arrayContaining([
      'schema',
      'kind',
      'acl',
      'authoring',
      'sectionTypes',
      'tree',
    ]));
    expect(manifest.properties).not.toHaveProperty('legacyMigration');
    expect(manifest.properties).not.toHaveProperty('blocks');
    expect(manifest.properties).not.toHaveProperty('sections');

    const sectionType = document.components.schemas.TreeSectionType as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    expect(sectionType.required).toEqual(expect.arrayContaining([
      'blocks',
      'checks',
      'review',
    ]));
    expect(sectionType.properties).not.toHaveProperty('section');

    for (const schema of [
      'TemplateManifestSchema1',
      'TemplateManifestSchema2',
      'TemplateApproval',
      'TemplateSection',
    ]) {
      expect(document.components.schemas[schema], schema).toBeUndefined();
    }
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

  it('documents the tree template registry', async () => {
    const document = await readDocument();
    expect(
      document.tags.some((entry) => entry.name === 'Templates'),
      'missing tag Templates',
    ).toBe(true);
    expect(
      document.tags.some((entry) => entry.name === 'Trees'),
      'missing tag Trees',
    ).toBe(true);
    expect(document.tags.some((entry) => entry.name === 'FlowDoc')).toBe(false);

    for (const [method, path] of [
      ['get', '/api/templates'],
      ['get', '/api/templates/{id}/versions/{version}'],
    ] as const) {
      expect(
        document.paths[path]?.[method],
        `missing OpenAPI operation ${method.toUpperCase()} ${path}`,
      ).toBeDefined();
    }

    const summary = document.components.schemas.TemplateSummary as {
      properties?: Record<string, unknown>;
    };
    expect(summary.properties).toMatchObject({
      kind: {const: 'tree'},
      requiredCount: expect.anything(),
      optionalCount: expect.anything(),
    });
  });
});
