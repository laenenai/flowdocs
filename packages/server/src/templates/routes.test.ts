import type {Server} from 'node:http';

import type {Hocuspocus} from '@hocuspocus/server';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  getTemplate: vi.fn(),
  listTemplates: vi.fn(),
  publishTemplate: vi.fn(),
  resolveScopeAccess: vi.fn(),
}));

vi.mock('../auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth.js')>()),
  resolveScopeAccess: mocks.resolveScopeAccess,
}));
vi.mock('./db.js', () => ({
  TemplateVersionConflict: class TemplateVersionConflict extends Error {
    readonly templateId: string;
    readonly version: string;
    constructor(templateId: string, version: string, detail: string) {
      super(`Template ${templateId}@${version} cannot be published: ${detail}`);
      this.name = 'TemplateVersionConflict';
      this.templateId = templateId;
      this.version = version;
    }
  },
  TemplateVersionExists: class TemplateVersionExists extends Error {
    readonly templateId: string;
    readonly version: string;
    constructor(templateId: string, version: string) {
      super(`Template ${templateId}@${version} already exists with a different manifest`);
      this.name = 'TemplateVersionExists';
      this.templateId = templateId;
      this.version = version;
    }
  },
  getTemplate: mocks.getTemplate,
  listTemplates: mocks.listTemplates,
  publishTemplate: mocks.publishTemplate,
}));

import {DEFAULT_TREE_MANIFEST, BLANK_TREE_MANIFEST} from './default-tree.js';
import {TemplateVersionConflict, TemplateVersionExists} from './db.js';
import {mountTemplateRoutes} from './routes.js';
import type {TemplateRecord} from './types.js';
import {AccessDeniedError, HttpError, NoSuchKeyError} from '../types.js';

function bucketScope() {
  return {
    actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
    admin: false,
    bucket: 'acme',
    prefix: '',
    role: 'owner' as const,
    service: false,
    wildcard: false,
  };
}

function record(overrides: Partial<TemplateRecord> = {}): TemplateRecord {
  return {
    templateId: DEFAULT_TREE_MANIFEST.id,
    version: DEFAULT_TREE_MANIFEST.version,
    scope: 'bucket',
    bucket: 'acme',
    status: 'published',
    label: DEFAULT_TREE_MANIFEST.label,
    manifest: DEFAULT_TREE_MANIFEST,
    manifestHash: 'hash',
    createdBy: 'ops',
    createdAt: '2026-12-06T10:00:00.000Z',
    publishedAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

const HOCUSPOCUS = {} as Hocuspocus;

type TestServer = {baseUrl: string; server: Server};

async function startServer(): Promise<TestServer> {
  const app = express();
  app.use(express.json({limit: '1mb'}));
  mountTemplateRoutes(app, HOCUSPOCUS, {
    templateAuthoringRateLimit: (_req, _res, next) => next(),
  });
  app.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (error instanceof HttpError) {
        res.status(error.status).json({
          error: error.message,
          ...(error.code === undefined ? {} : {code: error.code}),
          ...(error.details === undefined ? {} : {details: error.details}),
        });
        return;
      }
      res.status(500).json({error: 'Internal server error'});
    },
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  return {baseUrl: `http://127.0.0.1:${address.port}`, server};
}

async function get(path: string) {
  return fetch(`${testServer.baseUrl}${path}`);
}

async function post(path: string, body?: unknown) {
  return fetch(`${testServer.baseUrl}${path}`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body ?? {}),
  });
}

let testServer: TestServer;

beforeAll(async () => {
  testServer = await startServer();
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    testServer.server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.resolveScopeAccess.mockResolvedValue(bucketScope());
});

describe('GET /api/templates', () => {
  it('lists tree summaries for the caller bucket', async () => {
    mocks.listTemplates.mockResolvedValueOnce([
      record(),
      record({bucket: null, scope: 'deployment', templateId: 'shared-tree'}),
    ]);

    const response = await get('/api/templates');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      templates: [
        {
          id: DEFAULT_TREE_MANIFEST.id,
          version: '1.0.0',
          scope: 'bucket',
          label: DEFAULT_TREE_MANIFEST.label,
          kind: 'tree',
          requiredCount: 2,
          optionalCount: 1,
        },
        {
          id: 'shared-tree',
          version: '1.0.0',
          scope: 'deployment',
          label: DEFAULT_TREE_MANIFEST.label,
          kind: 'tree',
          requiredCount: 2,
          optionalCount: 1,
        },
      ],
    });
    expect(mocks.listTemplates).toHaveBeenCalledWith({bucket: 'acme'});
  });

  it('summarizes an empty blank tree as one required root', async () => {
    mocks.listTemplates.mockResolvedValueOnce([
      record({
        templateId: BLANK_TREE_MANIFEST.id,
        label: BLANK_TREE_MANIFEST.label,
        manifest: BLANK_TREE_MANIFEST,
      }),
    ]);
    const response = await get('/api/templates');
    await expect(response.json()).resolves.toMatchObject({
      templates: [{kind: 'tree', requiredCount: 1, optionalCount: 0}],
    });
  });

  it('returns 401 when the caller is unauthenticated', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(
      new HttpError(401, 'Authentication required'),
    );
    const response = await get('/api/templates');
    expect(response.status).toBe(401);
  });

  it('refuses document-narrowed tokens', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(
      new AccessDeniedError('Document tokens cannot list or create documents'),
    );
    const response = await get('/api/templates');
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({code: 'AccessDenied'});
  });
});

describe('GET /api/templates/:id/versions/:version', () => {
  it('returns the tree manifest for a template in the caller bucket', async () => {
    mocks.getTemplate.mockResolvedValueOnce(record());
    const response = await get(
      `/api/templates/${encodeURIComponent(DEFAULT_TREE_MANIFEST.id)}/versions/1.0.0`,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      templateId: DEFAULT_TREE_MANIFEST.id,
      version: '1.0.0',
      manifest: {schema: 1, kind: 'tree'},
    });
  });

  it('returns 404 for another bucket template without leaking it', async () => {
    mocks.getTemplate.mockResolvedValueOnce(null);
    const response = await get(`/api/templates/${encodeURIComponent('acme/tree')}/versions/1.0.0`);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      code: 'TemplateNotFound',
      error: 'Template not found',
    });
  });

  it('returns 401 when the caller is unauthenticated', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(
      new HttpError(401, 'Authentication required'),
    );
    const response = await get(`/api/templates/${encodeURIComponent('acme/tree')}/versions/1.0.0`);
    expect(response.status).toBe(401);
    expect(mocks.getTemplate).not.toHaveBeenCalled();
  });
});

describe('POST /api/templates', () => {
  const source = JSON.stringify(DEFAULT_TREE_MANIFEST);

  it('publishes a tree template with the verified actor as createdBy', async () => {
    mocks.publishTemplate.mockResolvedValueOnce(record());
    const response = await post('/api/templates', {
      source,
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      templateId: DEFAULT_TREE_MANIFEST.id,
      version: '1.0.0',
      scope: 'bucket',
      bucket: 'acme',
      status: 'published',
      manifestHash: 'hash',
    });
    expect(body).not.toHaveProperty('schemaVersion');
    expect(mocks.publishTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        manifest: expect.objectContaining({id: DEFAULT_TREE_MANIFEST.id}),
        scope: 'bucket',
        bucket: 'acme',
        createdBy: 'u1',
      }),
    );
  });

  it('rejects schema 3 with 422 and never publishes', async () => {
    const response = await post('/api/templates', {
      source: JSON.stringify({...DEFAULT_TREE_MANIFEST, schema: 3}),
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateInvalid'});
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('rejects a document template with 422 and never publishes', async () => {
    const response = await post('/api/templates', {
      source: JSON.stringify({
        schema: 1,
        id: 'acme/doc',
        version: '1.0.0',
        defaultLocale: 'en',
        label: {en: 'Doc'},
        approval: {mode: 'single', role: 'reviewer'},
        blocks: [],
        checks: [],
      }),
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(422);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('returns a specific 422 when bucket scope omits its bucket', async () => {
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket'});
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      code: 'TemplateBucketRequired',
      error: 'bucket is required for bucket scope',
    });
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('keeps malformed bucket names as 400 InvalidBucketName', async () => {
    const response = await post('/api/templates', {
      source,
      format: 'json',
      scope: 'bucket',
      bucket: 'INVALID',
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({code: 'InvalidBucketName'});
  });

  it.each([
    ['prefix-scoped owner', {prefix: 'projects/'}],
    ['document owner', {documentId: 'doc-1'}],
    ['editor', {role: 'editor'}],
  ])('denies a %s', async (_label, overrides) => {
    mocks.resolveScopeAccess.mockResolvedValueOnce({...bucketScope(), ...overrides});
    const response = await post('/api/templates', {
      source,
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(403);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('allows an admin to publish deployment-wide', async () => {
    mocks.resolveScopeAccess.mockResolvedValueOnce({
      ...bucketScope(),
      admin: true,
      service: true,
    });
    mocks.publishTemplate.mockResolvedValueOnce(
      record({bucket: null, scope: 'deployment'}),
    );
    const response = await post('/api/templates', {
      source,
      format: 'json',
      scope: 'deployment',
    });
    expect(response.status).toBe(201);
  });

  it('maps both conflict classes to distinct 409 codes', async () => {
    mocks.publishTemplate.mockRejectedValueOnce(
      new TemplateVersionExists(DEFAULT_TREE_MANIFEST.id, '1.0.0'),
    );
    let response = await post('/api/templates', {
      source,
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateVersionExists'});

    mocks.publishTemplate.mockRejectedValueOnce(
      new TemplateVersionConflict(DEFAULT_TREE_MANIFEST.id, '1.0.0', 'different scope'),
    );
    response = await post('/api/templates', {
      source,
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateVersionConflict'});
  });

  it('returns 422 with details.errors for invalid source and never publishes', async () => {
    const response = await post('/api/templates', {
      source: '{"schema":1,"kind":"tree","id":"x"}',
      format: 'json',
      scope: 'bucket',
      bucket: 'acme',
    });
    expect(response.status).toBe(422);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body.code).toBe('TemplateInvalid');
    expect(body.details.errors).toHaveLength(1);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });
});

describe('POST /api/templates/validate', () => {
  it('returns the normalized tree manifest and hash for valid source', async () => {
    const response = await post('/api/templates/validate', {
      source: JSON.stringify(DEFAULT_TREE_MANIFEST),
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      valid: true,
      manifest: {id: DEFAULT_TREE_MANIFEST.id, schema: 1, kind: 'tree'},
    });
    expect(body.manifestHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('returns 200 with a path-qualified error for invalid source', async () => {
    const response = await post('/api/templates/validate', {
      source: '{"schema":1,"kind":"tree","id":"x"}',
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.valid).toBe(false);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].path).toBe('$.version');
  });

  it('returns valid:false for a schema 3 tree', async () => {
    const response = await post('/api/templates/validate', {
      source: JSON.stringify({...DEFAULT_TREE_MANIFEST, schema: 3}),
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.valid).toBe(false);
    expect(body.errors[0].path).toBe('$.schema');
  });
});

describe('removed document review routes', () => {
  const doc = '/api/documents/11111111-1111-4111-8111-111111111111';

  it.each([
    ['GET', `${doc}/requirements`],
    ['POST', `${doc}/blocks/block-purpose/lock`],
    ['POST', `${doc}/blocks/block-purpose/approval`],
    ['POST', `${doc}/blocks/block-purpose/restore`],
    ['POST', `${doc}/submit`],
    ['POST', `${doc}/accept`],
    ['POST', `${doc}/return`],
    ['POST', `${doc}/reopen`],
    ['POST', `${doc}/comments/thread-1/blocking`],
  ] as const)('%s %s is gone', async (method, path) => {
    const response =
      method === 'GET'
        ? await get(path)
        : await post(path, {});
    expect(response.status).toBe(404);
  });
});

describe('unauthenticated document routes', () => {
  it('never reached the removed requirements handler', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(new NoSuchKeyError());
    const response = await get(
      '/api/documents/11111111-1111-4111-8111-111111111111/requirements',
    );
    expect(response.status).toBe(404);
  });
});
