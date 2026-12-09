import type {Server} from 'node:http';

import type {Hocuspocus} from '@hocuspocus/server';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  acceptDocument: vi.fn(),
  getRequirements: vi.fn(),
  getTemplate: vi.fn(),
  listTemplates: vi.fn(),
  publishTemplate: vi.fn(),
  recordBlockDecision: vi.fn(),
  reopenDocument: vi.fn(),
  requireBlockAccess: vi.fn(),
  requireDocumentAccess: vi.fn(),
  requireThreadAccess: vi.fn(),
  requireTreeContentCapability: vi.fn(),
  resolveScopeAccess: vi.fn(),
  returnDocument: vi.fn(),
  restoreDocumentBlock: vi.fn(),
  setBlockLock: vi.fn(),
  setCommentBlocking: vi.fn(),
  submitDocument: vi.fn(),
}));

vi.mock('../auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth.js')>()),
  requireDocumentAccess: mocks.requireDocumentAccess,
  resolveScopeAccess: mocks.resolveScopeAccess,
}));
vi.mock('../tree/content-access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tree/content-access.js')>()),
  requireTreeContentCapability: mocks.requireTreeContentCapability,
}));
vi.mock('./access.js', () => ({
  requireBlockAccess: mocks.requireBlockAccess,
  requireThreadAccess: mocks.requireThreadAccess,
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
vi.mock('./requirements.js', () => ({
  getRequirements: mocks.getRequirements,
}));
vi.mock('../comments-db.js', () => ({
  setCommentBlocking: mocks.setCommentBlocking,
}));
vi.mock('./restore.js', () => ({
  restoreDocumentBlock: mocks.restoreDocumentBlock,
}));
vi.mock('./lock.js', () => ({
  setBlockLock: mocks.setBlockLock,
  setLockHocuspocus: vi.fn(),
}));
vi.mock('./reviews.js', () => ({
  acceptDocument: mocks.acceptDocument,
  recordBlockDecision: mocks.recordBlockDecision,
  reopenDocument: mocks.reopenDocument,
  returnDocument: mocks.returnDocument,
  setReviewHocuspocus: vi.fn(),
  submitDocument: mocks.submitDocument,
}));

import {TemplateVersionConflict, TemplateVersionExists} from './db.js';
import {mountTemplateRoutes} from './routes.js';
import type {
  RequirementsProjection,
  TemplateManifest,
  TemplateRecord,
} from './types.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import {AccessDeniedError, HttpError, NoSuchKeyError} from '../types.js';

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

const TREE_MANIFEST: TreeTemplateManifest = {
  schema: 3,
  kind: 'tree',
  id: 'acme/tree',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Tree'},
  acl: {
    owner: {
      label: {en: 'Owner'},
      capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
    },
  },
  authoring: {
    presence: 'optional',
    removal: 'subtree',
    addChildren: 'any',
    minChildren: 0,
    maxChildren: null,
    renamable: true,
    movable: {reorder: true, reparent: true},
  },
  sectionTypes: {
    document: {label: {en: 'Document'}, content: {kind: 'document'}},
  },
  tree: {
    root: {
      key: 'root',
      type: 'document',
      label: {en: 'Tree'},
      authoring: {
        presence: 'required',
        removal: 'forbid',
        addChildren: 'any',
        minChildren: 0,
        maxChildren: null,
        renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [
        {
          key: 'required',
          type: 'document',
          label: {en: 'Required'},
          authoring: {presence: 'required'},
          children: [],
        },
        {
          key: 'optional',
          type: 'document',
          label: {en: 'Optional'},
          authoring: {presence: 'optional', initial: 'included'},
          children: [],
        },
      ],
    },
  },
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

function claims(
  role: 'viewer' | 'commenter' | 'editor' | 'reviewer' | 'owner' = 'owner',
) {
  return {
    actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
    bucket: 'acme',
    prefix: '',
    role,
  };
}

function blockAccess(
  blockId: string,
  capabilityClaims = claims(),
) {
  return {
    blockId,
    claims: capabilityClaims,
    documentId: '11111111-1111-4111-8111-111111111111',
    locked: false,
    readonly: false,
    sectionKey: 'finance',
  };
}

const HOCUSPOCUS = {} as Hocuspocus;

const PROJECTION: RequirementsProjection = {
  status: 'ready',
  manifestDigest: 'a'.repeat(64),
  template: {id: 'controlled-policy', version: '1.0.0', label: MANIFEST.label},
  summary: {
    requiredTotal: 2,
    requiredMet: 2,
    requiredApproved: 0,
    blockingComments: 0,
    submissionMet: true,
  },
  blocks: [
    {
      blockId: 'block-purpose',
      key: 'purpose',
      label: {en: 'Purpose'},
      blockType: 'heading',
      required: true,
      present: true,
      status: 'draft',
      instructions: {en: 'State why this policy exists.'},
      digest: 'b'.repeat(64),
      stale: false,
      tracked: true,
      submissionMet: true,
      latestSignoff: null,
      allowedActions: ['open'],
      sectionKey: null,
      readonly: false,
      locked: false,
      canUnlock: false,
      lastLockEvent: null,
      changedSinceAcceptance: false,
    },
  ],
  checks: [
    {
      id: 'purpose_present',
      kind: 'block_present',
      blockId: 'block-purpose',
      status: 'pass',
      message: 'The purpose is present.',
      severity: 'blocking',
      checkVersion: 1,
      details: {present: true},
      evaluatedAt: '2026-12-06T10:00:00.000Z',
    },
  ],
  comments: [],
  sections: [],
  workflow: {id: 'flowdoc/single-review', version: 1, state: 'ready'},
  digestVersion: 1,
  reasons: [],
  latestSignoff: null,
  latestStatusEvent: null,
  allowedActions: ['submit'],
  canManageBlockingComments: true,
};

type TestServer = {baseUrl: string; server: Server};

async function startServer(): Promise<TestServer> {
  const app = express();
  // Match the production body-parser limit so source-size failures reach the
  // route's more specific 422 response instead of Express's generic 413.
  app.use(express.json({limit: '1mb'}));
  mountTemplateRoutes(app, HOCUSPOCUS, {
    templateAuthoringRateLimit: (_req, _res, next) => next(),
  });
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
  mocks.requireDocumentAccess.mockResolvedValue(claims());
  mocks.requireBlockAccess.mockImplementation(async (_req, _hp, _doc, blockId) =>
    blockAccess(blockId),
  );
  mocks.requireThreadAccess.mockImplementation(
    async (_req, _hp, documentId, threadId) => ({
      ...blockAccess('block-purpose'),
      blockId: threadId,
      documentId,
    }),
  );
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

  it('summarizes tree placements rather than inventing document blocks', async () => {
    mocks.listTemplates.mockResolvedValueOnce([
      record({
        templateId: 'acme/tree',
        label: TREE_MANIFEST.label,
        manifest: TREE_MANIFEST,
        schemaVersion: 3,
      }),
    ]);

    const response = await get('/api/templates');

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      templates: [
        {
          id: 'acme/tree',
          version: '1.0.0',
          scope: 'bucket',
          label: TREE_MANIFEST.label,
          kind: 'tree',
          requiredCount: 2,
          optionalCount: 1,
        },
      ],
    });
  });

  it('honours a bucket query for scope and admin callers', async () => {
    mocks.resolveScopeAccess.mockResolvedValueOnce(bucketScope('beta'));
    mocks.listTemplates.mockResolvedValueOnce([]);

    const response = await get('/api/templates?bucket=beta');

    expect(response.status).toBe(200);
    expect(mocks.resolveScopeAccess).toHaveBeenCalledWith(
      expect.anything(),
      'beta',
    );
    expect(mocks.listTemplates).toHaveBeenCalledWith({bucket: 'beta'});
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

describe('POST /api/templates', () => {
  const source = JSON.stringify(MANIFEST);

  it('publishes a bucket template with the verified actor as createdBy', async () => {
    mocks.publishTemplate.mockResolvedValueOnce(record());
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      templateId: 'controlled-policy', version: '1.0.0', scope: 'bucket', bucket: 'acme',
      status: 'published', manifestHash: 'hash', schemaVersion: 1,
    });
    expect(mocks.publishTemplate).toHaveBeenCalledWith(expect.objectContaining({
      manifest: expect.objectContaining({id: 'controlled-policy'}),
      scope: 'bucket', bucket: 'acme', createdBy: 'u1',
    }));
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
      source, format: 'json', scope: 'bucket', bucket: 'INVALID',
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({code: 'InvalidBucketName'});
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('allows a bucket-wide owner JWT for its own bucket', async () => {
    mocks.publishTemplate.mockResolvedValueOnce(record());
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(201);
    expect(mocks.publishTemplate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['prefix-scoped owner', {prefix: 'projects/'}],
    ['document owner', {documentId: 'doc-1'}],
    ['editor', {role: 'editor'}],
  ])('denies a %s', async (_label, overrides) => {
    mocks.resolveScopeAccess.mockResolvedValueOnce({...bucketScope(), ...overrides});
    const response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(403);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('denies a deployment publish for a non-admin owner', async () => {
    const response = await post('/api/templates', {source, format: 'json', scope: 'deployment'});
    expect(response.status).toBe(403);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });

  it('allows an admin to publish deployment-wide', async () => {
    mocks.resolveScopeAccess.mockResolvedValueOnce({...bucketScope(), admin: true, service: true});
    mocks.publishTemplate.mockResolvedValueOnce(record({bucket: null, scope: 'deployment'}));
    const response = await post('/api/templates', {source, format: 'json', scope: 'deployment'});
    expect(response.status).toBe(201);
  });

  it('maps both conflict classes to distinct 409 codes', async () => {
    mocks.publishTemplate.mockRejectedValueOnce(new TemplateVersionExists('controlled-policy', '1.0.0'));
    let response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateVersionExists'});

    mocks.publishTemplate.mockRejectedValueOnce(new TemplateVersionConflict('controlled-policy', '1.0.0', 'different scope'));
    response = await post('/api/templates', {source, format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({code: 'TemplateVersionConflict'});
  });

  it('returns 422 with details.errors for invalid source and never publishes', async () => {
    const response = await post('/api/templates', {source: '{"schema":1,"id":"x"}', format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(response.status).toBe(422);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body.code).toBe('TemplateInvalid');
    expect(body.details.errors).toHaveLength(1);
    expect(mocks.publishTemplate).not.toHaveBeenCalled();
  });
});

describe('POST /api/templates/validate', () => {
  it('returns the normalized manifest and hash for valid source', async () => {
    const response = await post('/api/templates/validate', {
      source: JSON.stringify(MANIFEST),
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      valid: true,
      manifest: {id: MANIFEST.id, version: MANIFEST.version, schema: MANIFEST.schema},
    });
    expect(body.manifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(mocks.resolveScopeAccess).toHaveBeenCalledTimes(1);
  });

  it('returns 200 with a path-qualified error for invalid source', async () => {
    const response = await post('/api/templates/validate', {
      source: '{"schema":1,"id":"x"}',
      format: 'json',
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.valid).toBe(false);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0].path).toBe('$.version');
  });

  it.each([
    ['an anchor/alias', 'base: &base reviewer\ncopy: *base', '$.base'],
    ['a duplicate mapping key', 'id: first\nid: second', '$.id'],
    ['a custom tag', 'id: !custom test-policy', '$.id'],
    ['an unquoted numeric version', 'version: 1.0', '$.version'],
  ])('returns 200 valid:false rather than 500 for %s', async (_label, source, path) => {
    const response = await post('/api/templates/validate', {source, format: 'yaml'});
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      valid: false,
      errors: [{path, message: expect.any(String)}],
    });
  });

  it('rejects multibyte source by UTF-8 bytes rather than code units', async () => {
    const source = 'é'.repeat(128 * 1024 + 1);
    expect(source.length).toBeLessThan(256 * 1024);
    expect(Buffer.byteLength(source, 'utf8')).toBeGreaterThan(256 * 1024);
    const response = await post('/api/templates/validate', {source, format: 'yaml'});
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({code: 'SourceTooLarge'});
  });

  it('rejects a malformed request body with 422 and disables caching', async () => {
    const response = await post('/api/templates/validate', {format: 'yaml'});
    expect(response.status).toBe(422);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('requires an authenticated collection scope and disables caching', async () => {
    mocks.resolveScopeAccess.mockRejectedValueOnce(new HttpError(401, 'Authentication required'));
    const response = await post('/api/templates/validate', {
      source: JSON.stringify(MANIFEST),
      format: 'json',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('GET /api/documents/:id/requirements', () => {
  it('returns the projection for an accessible document', async () => {
    mocks.getRequirements.mockResolvedValueOnce(PROJECTION);

    const response = await get(
      '/api/documents/11111111-1111-4111-8111-111111111111/requirements',
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(PROJECTION);
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      'read',
    );
    expect(mocks.getRequirements).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      hocuspocus: HOCUSPOCUS,
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      claims: claims('owner'),
    });
  });

  it('projects read-only capabilities for a viewer', async () => {
    mocks.requireDocumentAccess.mockResolvedValueOnce(claims('viewer'));
    mocks.getRequirements.mockResolvedValueOnce({
      ...PROJECTION,
      allowedActions: [],
      canManageBlockingComments: false,
    });

    const response = await get(
      '/api/documents/11111111-1111-4111-8111-111111111111/requirements',
    );

    expect(response.status).toBe(200);
    expect(mocks.getRequirements).toHaveBeenCalledWith(
      expect.objectContaining({
        claims: claims('viewer'),
      }),
    );
  });

  it('returns 404 when the document is outside the caller scope', async () => {
    mocks.requireDocumentAccess.mockRejectedValueOnce(new NoSuchKeyError());

    const response = await get(
      '/api/documents/11111111-1111-4111-8111-111111111111/requirements',
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      code: 'NoSuchKey',
      error: 'Document not found',
    });
    expect(mocks.getRequirements).not.toHaveBeenCalled();
  });

  it('returns 401 when the caller is unauthenticated', async () => {
    mocks.requireDocumentAccess.mockRejectedValueOnce(
      new HttpError(401, 'Authentication required'),
    );

    const response = await get(
      '/api/documents/11111111-1111-4111-8111-111111111111/requirements',
    );

    expect(response.status).toBe(401);
    expect(mocks.getRequirements).not.toHaveBeenCalled();
  });

  it('projects review without write for a reviewer', async () => {
    mocks.requireDocumentAccess.mockResolvedValueOnce(claims('reviewer'));
    mocks.getRequirements.mockResolvedValueOnce(PROJECTION);

    const response = await get(
      '/api/documents/11111111-1111-4111-8111-111111111111/requirements',
    );

    expect(response.status).toBe(200);
    expect(mocks.getRequirements).toHaveBeenCalledWith(
      expect.objectContaining({
        claims: claims('reviewer'),
      }),
    );
  });
});

const DOC = '/api/documents/11111111-1111-4111-8111-111111111111';

const SIGNOFF = {
  id: 'signoff-1',
  documentId: '11111111-1111-4111-8111-111111111111',
  blockId: 'block-purpose',
  stage: 'approval',
  decision: 'approved' as const,
  reviewerId: 'u1',
  reviewerName: 'Ada',
  contentDigest: 'b'.repeat(64),
  templateVersion: '1.0.0',
  reason: null,
  createdAt: '2026-12-06T10:00:00.000Z',
};

const EVENT = {
  id: 'event-1',
  documentId: '11111111-1111-4111-8111-111111111111',
  event: 'submit' as const,
  actorId: 'u1',
  actorName: 'Ada',
  reason: null,
  manifestDigest: 'a'.repeat(64),
  snapshot: null,
  createdAt: '2026-12-06T10:00:00.000Z',
};

const THREAD = {
  id: 'thread-1',
  documentId: '11111111-1111-4111-8111-111111111111',
  quote: 'Needs a citation',
  body: 'Please cite this',
  author: {color: '#2563eb', id: 'u1', name: 'Ada'},
  anchor: {kind: 'text' as const},
  blockId: 'block-purpose',
  blocking: true,
  blockingMarkedBy: 'u1',
  blockingMarkedAt: '2026-12-06T10:00:00.000Z',
  resolved: false,
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T10:00:00.000Z',
  replies: [],
};

describe('POST /api/documents/:id/comments/:threadId/blocking', () => {
  it('marks a thread blocking with review access', async () => {
    mocks.setCommentBlocking.mockResolvedValueOnce(THREAD);

    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: true,
      reason: 'Needs a citation',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({thread: THREAD});
    expect(mocks.requireThreadAccess).toHaveBeenCalledWith(
      expect.anything(),
      HOCUSPOCUS,
      '11111111-1111-4111-8111-111111111111',
      'thread-1',
      'review',
    );
    expect(mocks.setCommentBlocking).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      threadId: 'thread-1',
      blocking: true,
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: 'Needs a citation',
      claims: claims(),
    });
  });

  it('clears blocking with review access', async () => {
    mocks.setCommentBlocking.mockResolvedValueOnce({
      ...THREAD,
      blocking: false,
    });

    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: false,
    });

    expect(response.status).toBe(200);
    expect(mocks.setCommentBlocking).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      threadId: 'thread-1',
      blocking: false,
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: undefined,
      claims: claims(),
    });
  });

  it('lets the document author mark blocking without a self-approval gate', async () => {
    const author = {color: '#2563eb', id: 'user-author', name: 'Ada'};
    mocks.requireThreadAccess.mockResolvedValueOnce({
      ...blockAccess('block-purpose'),
      claims: {
        actor: author,
        bucket: 'acme',
        prefix: '',
        role: 'owner',
      },
    });
    mocks.setCommentBlocking.mockResolvedValueOnce({
      ...THREAD,
      blockingMarkedBy: author.id,
    });

    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: true,
      reason: 'Author spotted a regression',
    });

    expect(response.status).toBe(200);
    expect(mocks.requireThreadAccess).toHaveBeenCalledWith(
      expect.anything(),
      HOCUSPOCUS,
      '11111111-1111-4111-8111-111111111111',
      'thread-1',
      'review',
    );
    expect(mocks.setCommentBlocking).toHaveBeenCalledWith(
      expect.objectContaining({actor: author, blocking: true}),
    );
  });

  it('rejects callers without review access', async () => {
    mocks.requireThreadAccess.mockRejectedValueOnce(
      new HttpError(403, 'You cannot review this block.', 'ReviewDenied'),
    );

    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: true,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'ReviewDenied',
    });
    expect(mocks.setCommentBlocking).not.toHaveBeenCalled();
  });

  it('refuses a commenter marking a blocking thread', async () => {
    mocks.requireThreadAccess.mockRejectedValueOnce(
      new HttpError(403, 'You cannot review this block.', 'ReviewDenied'),
    );

    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: true,
    });

    expect(response.status).toBe(403);
    expect(mocks.setCommentBlocking).not.toHaveBeenCalled();
  });

  it('rejects a non-boolean blocking value with 422', async () => {
    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: 'yes',
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      code: 'InvalidBlocking',
    });
    expect(mocks.setCommentBlocking).not.toHaveBeenCalled();
  });

  it('rejects a malformed thread id with 400', async () => {
    const response = await post(
      `${DOC}/comments/not%20a%20thread/blocking`,
      {blocking: true},
    );

    expect(response.status).toBe(400);
    expect(mocks.setCommentBlocking).not.toHaveBeenCalled();
  });

  it('returns 404 for a thread outside the document scope', async () => {
    mocks.setCommentBlocking.mockResolvedValueOnce(null);

    const response = await post(`${DOC}/comments/thread-1/blocking`, {
      blocking: true,
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: 'Comment thread not found',
    });
  });
});

describe('POST /api/documents/:id/blocks/:blockId/lock', () => {
  const LOCK = {
    blockId: 'block-purpose',
    locked: false,
    event: {
      action: 'unlock' as const,
      actorId: 'u1',
      actorName: 'Ada',
      reason: 'Finance signed off',
      createdAt: '2026-12-06T10:00:00.000Z',
    },
  };

  it('unlocks a readonly block with document read and tree edit access', async () => {
    mocks.setBlockLock.mockResolvedValueOnce(LOCK);

    const response = await post(`${DOC}/blocks/block-purpose/lock`, {
      locked: false,
      reason: 'Finance signed off',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(LOCK);
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      'read',
    );
    expect(mocks.requireTreeContentCapability).toHaveBeenCalledWith(
      expect.anything(), claims(), '11111111-1111-4111-8111-111111111111', 'write',
    );
    expect(mocks.setBlockLock).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      blockId: 'block-purpose',
      locked: false,
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: 'Finance signed off',
      claims: claims(),
    });
  });

  it('re-locks with the same route and no reason', async () => {
    mocks.setBlockLock.mockResolvedValueOnce({
      ...LOCK,
      locked: true,
      event: {...LOCK.event, action: 'lock'},
    });

    const response = await post(`${DOC}/blocks/block-purpose/lock`, {
      locked: true,
    });

    expect(response.status).toBe(200);
    expect(mocks.setBlockLock).toHaveBeenCalledWith(
      expect.objectContaining({locked: true, reason: undefined}),
    );
  });

  it('maps a policy denial to 403', async () => {
    mocks.setBlockLock.mockRejectedValueOnce(
      new HttpError(403, 'Your role cannot unlock this block.', 'UnlockDenied'),
    );

    const response = await post(`${DOC}/blocks/block-purpose/lock`, {
      locked: false,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      code: 'UnlockDenied',
    });
  });

  it('maps an unknown block to 404', async () => {
    mocks.setBlockLock.mockRejectedValueOnce(
      new HttpError(404, 'Block not found: block-missing', 'BlockNotFound'),
    );

    const response = await post(`${DOC}/blocks/block-missing/lock`, {
      locked: false,
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      code: 'BlockNotFound',
    });
  });

  it('maps a non-readonly block to 409', async () => {
    mocks.setBlockLock.mockRejectedValueOnce(
      new HttpError(409, 'Block is not readonly', 'NotReadonly'),
    );

    const response = await post(`${DOC}/blocks/block-purpose/lock`, {
      locked: true,
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: 'NotReadonly',
    });
  });

  it('rejects a non-boolean locked value with 422', async () => {
    const response = await post(`${DOC}/blocks/block-purpose/lock`, {
      locked: 'yes',
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      code: 'InvalidLock',
    });
    expect(mocks.setBlockLock).not.toHaveBeenCalled();
  });

  it('rejects an empty body with 422', async () => {
    const response = await post(`${DOC}/blocks/block-purpose/lock`);

    expect(response.status).toBe(422);
    expect(mocks.setBlockLock).not.toHaveBeenCalled();
  });

  it('requires read access before parsing the body', async () => {
    mocks.requireDocumentAccess.mockRejectedValueOnce(
      new HttpError(403, 'Read access required', 'AccessDenied'),
    );

    const response = await post(`${DOC}/blocks/block-purpose/lock`, {
      locked: false,
    });

    expect(response.status).toBe(403);
    expect(mocks.setBlockLock).not.toHaveBeenCalled();
  });
});

describe('POST review routes', () => {
  it('records a block decision for a reviewer', async () => {
    mocks.recordBlockDecision.mockResolvedValueOnce(SIGNOFF);

    const response = await post(`${DOC}/blocks/block-purpose/approval`, {
      decision: 'approved',
      expectedDigest: 'b'.repeat(64),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(SIGNOFF);
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      'read',
    );
    expect(mocks.requireTreeContentCapability).toHaveBeenCalledWith(
      expect.anything(), claims(), '11111111-1111-4111-8111-111111111111', 'review',
    );
    expect(mocks.recordBlockDecision).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      blockId: 'block-purpose',
      decision: 'approved',
      expectedDigest: 'b'.repeat(64),
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: undefined,
      claims: claims(),
    });
  });

  it('requires document review via tree and nested policy even when the body forges a role', async () => {
    mocks.recordBlockDecision.mockResolvedValueOnce(SIGNOFF);

    const response = await post(`${DOC}/blocks/block-purpose/approval`, {
      decision: 'approved',
      expectedDigest: 'b'.repeat(64),
      role: 'reviewer',
    });

    expect(response.status).toBe(200);
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      'read',
    );
    expect(mocks.requireTreeContentCapability).toHaveBeenCalledWith(
      expect.anything(), claims(), '11111111-1111-4111-8111-111111111111', 'review',
    );
  });

  it('lets a section reviewer approve their block and maps another-section denial', async () => {
    const financeReviewer = {
      actor: {color: '#db2777', id: 'user-amina', name: 'Amina'},
      bucket: 'acme',
      prefix: '',
      role: 'commenter' as const,
      templateRoles: {'controlled-policy': ['finance-reviewer']},
    };
    mocks.requireDocumentAccess.mockResolvedValue(financeReviewer);
    mocks.recordBlockDecision.mockResolvedValueOnce(SIGNOFF);

    const response = await post(`${DOC}/blocks/block-purpose/approval`, {
      decision: 'approved',
      expectedDigest: 'b'.repeat(64),
    });
    expect(response.status).toBe(200);
    expect(mocks.recordBlockDecision).toHaveBeenCalledWith(
      expect.objectContaining({claims: financeReviewer}),
    );

    mocks.recordBlockDecision.mockRejectedValueOnce(
      new HttpError(
        403,
        'You cannot review this block.',
        'ReviewDenied',
        {
          reasons: [
            {
              code: 'ReviewDenied',
              message: 'You cannot review this block.',
              target: 'block',
            },
          ],
        },
      ),
    );
    const denied = await post(`${DOC}/blocks/block-other/approval`, {
      decision: 'approved',
      expectedDigest: 'c'.repeat(64),
    });
    expect(denied.status).toBe(403);
    await expect(denied.json()).resolves.toMatchObject({code: 'ReviewDenied'});
  });

  it('refuses a section reviewer accepting the whole document', async () => {
    mocks.requireDocumentAccess.mockRejectedValueOnce(
      new HttpError(403, 'Insufficient permissions'),
    );

    const response = await post(`${DOC}/accept`, {
      expectedManifestDigest: 'a'.repeat(64),
    });

    expect(response.status).toBe(403);
    expect(mocks.acceptDocument).not.toHaveBeenCalled();
  });

  it('rejects an invalid block decision with 422', async () => {
    const response = await post(`${DOC}/blocks/block-purpose/approval`, {
      decision: 'looks-good',
      expectedDigest: 'b'.repeat(64),
      role: 'reviewer',
    });

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      code: 'InvalidDecision',
    });
    expect(mocks.recordBlockDecision).not.toHaveBeenCalled();
  });

  it('submits with write, not review, even when the body forges a role', async () => {
    mocks.submitDocument.mockResolvedValueOnce(EVENT);

    const response = await post(`${DOC}/submit`, {
      expectedManifestDigest: 'a'.repeat(64),
      role: 'reviewer',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(EVENT);
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      'write',
    );
    expect(mocks.submitDocument).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      expectedManifestDigest: 'a'.repeat(64),
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      claims: claims(),
    });
  });

  it('accepts with review and passes the reason', async () => {
    mocks.acceptDocument.mockResolvedValueOnce({
      ...EVENT,
      event: 'accept',
      reason: 'Looks good',
    });

    const response = await post(`${DOC}/accept`, {
      expectedManifestDigest: 'a'.repeat(64),
      reason: 'Looks good',
    });

    expect(response.status).toBe(200);
    expect(mocks.requireDocumentAccess).toHaveBeenCalledWith(
      expect.anything(),
      '11111111-1111-4111-8111-111111111111',
      'review',
    );
    expect(mocks.acceptDocument).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      expectedManifestDigest: 'a'.repeat(64),
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: 'Looks good',
      claims: claims(),
    });
  });

  it('returns with review', async () => {
    mocks.returnDocument.mockResolvedValueOnce({
      ...EVENT,
      event: 'return',
      reason: 'Needs work',
    });

    const response = await post(`${DOC}/return`, {
      expectedManifestDigest: 'a'.repeat(64),
      reason: 'Needs work',
    });

    expect(response.status).toBe(200);
    expect(mocks.returnDocument).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      expectedManifestDigest: 'a'.repeat(64),
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: 'Needs work',
      claims: claims(),
    });
  });

  it('reopens with review', async () => {
    mocks.reopenDocument.mockResolvedValueOnce({
      ...EVENT,
      event: 'reopen',
      reason: 'New evidence',
    });

    const response = await post(`${DOC}/reopen`, {reason: 'New evidence'});

    expect(response.status).toBe(200);
    expect(mocks.reopenDocument).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
      reason: 'New evidence',
      claims: claims(),
    });
  });

  it('restores a deleted block with write access and the original id', async () => {
    mocks.restoreDocumentBlock.mockResolvedValueOnce({
      blockId: 'block-purpose',
    });

    const response = await post(`${DOC}/blocks/block-purpose/restore`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({blockId: 'block-purpose'});
    expect(mocks.requireBlockAccess).toHaveBeenCalledWith(
      expect.anything(),
      HOCUSPOCUS,
      '11111111-1111-4111-8111-111111111111',
      'block-purpose',
      'write',
    );
    expect(mocks.restoreDocumentBlock).toHaveBeenCalledWith({
      documentId: '11111111-1111-4111-8111-111111111111',
      blockId: 'block-purpose',
      hocuspocus: HOCUSPOCUS,
      actor: {color: '#2563eb', id: 'u1', name: 'Ada'},
    });
  });

  it('refuses a section editor restoring a block outside their section', async () => {
    mocks.requireBlockAccess.mockRejectedValueOnce(
      new HttpError(403, 'You cannot edit this block.', 'WriteDenied'),
    );

    const response = await post(`${DOC}/blocks/block-other/restore`);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({code: 'WriteDenied'});
    expect(mocks.restoreDocumentBlock).not.toHaveBeenCalled();
  });

  it('maps an untracked restore to 404 and an already-present restore to 409', async () => {
    mocks.restoreDocumentBlock.mockRejectedValueOnce(
      new HttpError(404, 'Block is not tracked by this document', 'BlockNotFound'),
    );
    const missing = await post(`${DOC}/blocks/missing/restore`);
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({code: 'BlockNotFound'});

    mocks.restoreDocumentBlock.mockRejectedValueOnce(
      new HttpError(409, 'Block is already present', 'BlockAlreadyPresent'),
    );
    const present = await post(`${DOC}/blocks/block-purpose/restore`);
    expect(present.status).toBe(409);
    await expect(present.json()).resolves.toMatchObject({
      code: 'BlockAlreadyPresent',
    });
  });

  it('maps a stale digest to 409 BlockChanged', async () => {
    mocks.recordBlockDecision.mockRejectedValueOnce(
      new HttpError(409, 'Block content changed', 'BlockChanged'),
    );

    const response = await post(`${DOC}/blocks/block-purpose/approval`, {
      decision: 'approved',
      expectedDigest: 'c'.repeat(64),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      code: 'BlockChanged',
      error: 'Block content changed',
    });
  });

  it('maps self-approval to 403 SelfApproval', async () => {
    mocks.acceptDocument.mockRejectedValueOnce(
      new HttpError(403, 'Authors cannot review their own document', 'SelfApproval'),
    );

    const response = await post(`${DOC}/accept`, {
      expectedManifestDigest: 'a'.repeat(64),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      code: 'SelfApproval',
      error: 'Authors cannot review their own document',
    });
  });
});
