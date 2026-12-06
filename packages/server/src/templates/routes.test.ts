import type {Server} from 'node:http';

import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  getTemplate: vi.fn(),
  listTemplates: vi.fn(),
  resolveScopeAccess: vi.fn(),
}));

vi.mock('../auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth.js')>()),
  resolveScopeAccess: mocks.resolveScopeAccess,
}));
vi.mock('./db.js', () => ({
  getTemplate: mocks.getTemplate,
  listTemplates: mocks.listTemplates,
}));

import {mountTemplateRoutes} from './routes.js';
import type {TemplateManifest, TemplateRecord} from './types.js';
import {AccessDeniedError, HttpError} from '../types.js';

const MANIFEST: TemplateManifest = {
  schema: 1,
  id: 'controlled-policy',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
  approval: {mode: 'single', role: 'reviewer'},
  blocks: [
    {
      key: 'purpose',
      type: 'heading',
      level: 1,
      label: {en: 'Purpose'},
      required: true,
      instructions: {en: 'State why this policy exists.'},
    },
    {
      key: 'scope',
      type: 'paragraph',
      label: {en: 'Scope'},
      required: true,
      instructions: {en: 'Say what is in scope.'},
    },
    {
      key: 'appendix',
      type: 'paragraph',
      label: {en: 'Appendix'},
      required: false,
    },
  ],
  checks: [],
};

function record(overrides: Partial<TemplateRecord> = {}): TemplateRecord {
  return {
    templateId: 'controlled-policy',
    version: '1.0.0',
    scope: 'bucket',
    bucket: 'acme',
    status: 'published',
    label: MANIFEST.label,
    manifest: MANIFEST,
    manifestHash: 'hash',
    schemaVersion: 1,
    createdBy: 'ops',
    createdAt: '2026-12-06T10:00:00.000Z',
    publishedAt: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

function bucketScope(bucket = 'acme') {
  return {
    actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
    admin: false,
    bucket,
    prefix: '',
    role: 'owner' as const,
    service: false,
    wildcard: false,
  };
}

type TestServer = {baseUrl: string; server: Server};

async function startServer(): Promise<TestServer> {
  const app = express();
  mountTemplateRoutes(app);
  app.use(
    (
      error: unknown,
      _req: Request,
      res: Response,
      _next: NextFunction,
    ) => {
      if (error instanceof HttpError) {
        res.status(error.status).json({
          error: error.message,
          ...(error.code === undefined ? {} : {code: error.code}),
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
  it('lists summaries for the caller bucket and deployment templates', async () => {
    mocks.listTemplates.mockResolvedValueOnce([
      record(),
      record({bucket: null, scope: 'deployment', templateId: 'shared-policy'}),
    ]);

    const response = await get('/api/templates');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      templates: [
        {
          id: 'controlled-policy',
          version: '1.0.0',
          scope: 'bucket',
          label: MANIFEST.label,
          requiredCount: 2,
          optionalCount: 1,
        },
        {
          id: 'shared-policy',
          version: '1.0.0',
          scope: 'deployment',
          label: MANIFEST.label,
          requiredCount: 2,
          optionalCount: 1,
        },
      ],
    });
    expect(mocks.listTemplates).toHaveBeenCalledWith({bucket: 'acme'});
    expect(mocks.resolveScopeAccess).toHaveBeenCalledTimes(1);
  });

  it('returns 401 when the caller is unauthenticated', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(
      new HttpError(401, 'Authentication required'),
    );

    const response = await get('/api/templates');

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      error: 'Authentication required',
    });
  });

  it('refuses document-narrowed tokens', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(
      new AccessDeniedError('Document tokens cannot list or create documents'),
    );

    const response = await get('/api/templates');

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      code: 'AccessDenied',
      error: 'Document tokens cannot list or create documents',
    });
  });
});

describe('GET /api/templates/:id/versions/:version', () => {
  it('returns the manifest for a template in the caller bucket', async () => {
    mocks.getTemplate.mockResolvedValueOnce(record());

    const response = await get(
      '/api/templates/controlled-policy/versions/1.0.0',
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      templateId: 'controlled-policy',
      version: '1.0.0',
      scope: 'bucket',
      label: MANIFEST.label,
      manifest: MANIFEST,
    });
    expect(Object.keys(body).sort()).toEqual([
      'label',
      'manifest',
      'scope',
      'templateId',
      'version',
    ]);
    expect(mocks.getTemplate).toHaveBeenCalledWith(
      'controlled-policy',
      '1.0.0',
      {bucket: 'acme'},
    );
  });

  it('returns a deployment template to any bucket', async () => {
    mocks.getTemplate.mockResolvedValueOnce(
      record({bucket: null, scope: 'deployment'}),
    );

    const response = await get(
      '/api/templates/controlled-policy/versions/1.0.0',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      scope: 'deployment',
      templateId: 'controlled-policy',
    });
  });

  it('returns 404 for another bucket template without leaking it', async () => {
    mocks.getTemplate.mockResolvedValueOnce(null);

    const response = await get(
      '/api/templates/controlled-policy/versions/1.0.0',
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      code: 'TemplateNotFound',
      error: 'Template not found',
    });
    expect(mocks.getTemplate).toHaveBeenCalledWith(
      'controlled-policy',
      '1.0.0',
      {bucket: 'acme'},
    );
  });

  it('returns 401 when the caller is unauthenticated', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(
      new HttpError(401, 'Authentication required'),
    );

    const response = await get(
      '/api/templates/controlled-policy/versions/1.0.0',
    );

    expect(response.status).toBe(401);
    expect(mocks.getTemplate).not.toHaveBeenCalled();
  });
});
