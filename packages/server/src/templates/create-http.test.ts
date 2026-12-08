import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import type {Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => {
  const documentId = '11111111-1111-4111-8111-111111111111';

  return {
    createDocumentFromTemplate: vi.fn(),
    createDocumentRecord: vi.fn(),
    documentId,
    getBucket: vi.fn(async (name: string) =>
      name === 'acme' || name === 'beta' || name === 'default'
        ? {createdAt: '2026-12-05T00:00:00.000Z', name}
        : null,
    ),
    getExactTemplate: vi.fn(),
    getTemplate: vi.fn(),
    instantiateTree: vi.fn(),
    latestPublishedVersion: vi.fn(),
    lookupDocument: vi.fn(async () => null),
    recordCreated: vi.fn(async () => undefined),
  };
});

vi.mock('../assets.js', () => ({
  AssetNotFoundError: class AssetNotFoundError extends Error {},
  AssetTooLargeError: class AssetTooLargeError extends Error {},
  UnsupportedImageError: class UnsupportedImageError extends Error {},
  assertStorageConfigured: vi.fn(async () => undefined),
  deleteAsset: vi.fn(),
  readAsset: vi.fn(),
  uploadAsset: vi.fn(),
}));

vi.mock('../assets-db.js', () => ({getAsset: vi.fn()}));

vi.mock('../db.js', () => ({
  createDocumentFromTemplate: mocks.createDocumentFromTemplate,
  createDocumentRecord: mocks.createDocumentRecord,
  deleteDocumentRecord: vi.fn(async () => true),
  documentExists: vi.fn(async () => true),
  getDocument: vi.fn(),
  getDocumentLocation: vi.fn(),
  getDocumentState: vi.fn(async () => null),
  listDocuments: vi.fn(async () => []),
  moveDocumentRecord: vi.fn(),
  pool: {query: vi.fn(async () => ({rowCount: 0, rows: []}))},
  renameDocument: vi.fn(),
  updateDocumentState: vi.fn(async () => undefined),
}));

vi.mock('../buckets-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../buckets-db.js')>();
  return {
    ...actual,
    getBucket: mocks.getBucket,
    lookupDocument: mocks.lookupDocument,
  };
});

vi.mock('../comments-db.js', () => ({
  addCommentReply: vi.fn(),
  createCommentThread: vi.fn(),
  deleteCommentThread: vi.fn(),
  listCommentThreads: vi.fn(async () => []),
  listCommentThreadPage: vi.fn(async () => ({items: [],nextCursor: null})),
  listCommentReplyPage: vi.fn(async () => ({items: [],nextCursor: null})),
  setCommentResolved: vi.fn(),
}));

vi.mock('../history-db.js', () => ({
  getVersion: vi.fn(),
  listVersions: vi.fn(async () => []),
}));

vi.mock('../markdown.js', () => ({
  deleteBlock: vi.fn(),
  exportDocumentMarkdown: vi.fn(async () => ''),
  importDocumentMarkdown: vi.fn(),
  insertBlocks: vi.fn(),
  listBlocks: vi.fn(async () => []),
  markdownFromYState: vi.fn(() => ''),
  readBlockMarkdown: vi.fn(async () => ''),
  replaceBlockMarkdown: vi.fn(),
  restoreDocumentFromJSON: vi.fn(),
}));

vi.mock('../seed.js', () => ({
  createInitialState: vi.fn(() => new Uint8Array([1, 2, 3])),
  readStateAsJSON: vi.fn(() => ({root: {}})),
}));

vi.mock('../templates/db.js', () => ({
  getExactTemplate: mocks.getExactTemplate,
  getTemplate: mocks.getTemplate,
  latestPublishedVersion: mocks.latestPublishedVersion,
}));

vi.mock('../tree/instantiate.js', () => ({
  instantiateTree: mocks.instantiateTree,
}));

vi.mock('../translation-db.js', () => ({
  deleteTranslation: vi.fn(),
  getTranslation: vi.fn(),
  listTranslations: vi.fn(async () => []),
}));

vi.mock('../translation.js', () => ({translateDocument: vi.fn()}));

import {DEFAULT_TREE_MANIFEST} from './default-tree.js';
import {parseTreeTemplateManifest} from './tree-manifest.js';
import type {TemplateManifest, TemplateRecord} from './types.js';
import {templateManifestHash} from './validate.js';

const ISSUER = 'https://app.example.test';
const AUDIENCE = 'lexical-collab';
const SERVICE_TOKEN = 'test-service-token';
const DOCUMENT_ID = mocks.documentId;

const MANIFEST: TemplateManifest = {
  schema: 1,
  id: 'controlled-policy',
  version: '1.2.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy'},
  approval: {mode: 'single', role: 'reviewer'},
  blocks: [
    {
      key: 'purpose',
      type: 'heading',
      level: 1,
      label: {en: 'Purpose', ar: 'الغرض'},
      required: true,
      instructions: {en: 'State why this policy exists.'},
      initialText: {en: 'Purpose', ar: 'الغرض'},
    },
    {
      key: 'scope',
      type: 'paragraph',
      label: {en: 'Scope'},
      required: true,
      instructions: {en: 'Say what is in scope.'},
      initialText: {en: 'Say what is in scope.'},
    },
  ],
  checks: [],
};

// Raw schema-2 fixture: ACL capabilities use the authoring vocabulary
// (`edit`); `parseTemplateManifest` normalizes them to `write`.
const SCHEMA2_MANIFEST: TemplateManifest = {
  schema: 2,
  id: 'controlled-policy',
  version: '2.0.0',
  defaultLocale: 'en',
  label: {en: 'Controlled policy'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [
    {
      key: 'finance',
      label: {en: 'Finance'},
      instructions: {en: 'Budget, assumptions, and financial risks.'},
      lockOverrideRoles: ['finance-reviewer'],
    },
    {
      key: 'legal',
      label: {en: 'Legal'},
      instructions: {en: 'Jurisdiction, obligations, and approvals.'},
    },
  ],
  acl: {
    'finance-reviewer': {
      label: {en: 'Finance reviewer'},
      sections: {finance: ['edit']},
    },
    'legal-person': {
      label: {en: 'Legal counsel'},
      sections: {legal: ['edit']},
    },
  },
  blocks: [
    {
      key: 'budget',
      section: 'finance',
      type: 'table',
      required: true,
      readonly: true,
      label: {en: 'Budget'},
      instructions: {en: 'One row per cost centre.'},
      table: {columns: ['Cost centre', 'Amount']},
    },
    {
      key: 'assumptions',
      section: 'finance',
      type: 'paragraph',
      required: false,
      label: {en: 'Assumptions'},
      initialText: {en: 'Modeling notes'},
    },
    {
      key: 'jurisdiction',
      section: 'legal',
      type: 'paragraph',
      required: true,
      label: {en: 'Jurisdiction'},
      instructions: {en: 'State the governing law.'},
      initialText: {en: 'Governing law'},
    },
  ],
  checks: [],
} as unknown as TemplateManifest;

const TREE_MANIFEST = parseTreeTemplateManifest({
  schema: 3,
  kind: 'tree',
  id: 'acme/tree',
  version: '3.0.0',
  defaultLocale: 'en',
  label: 'Tree',
  acl: {
    owner: {
      label: 'Owner',
      capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
    },
  },
  authoring: {
    presence: 'optional', removal: 'subtree', addChildren: 'none',
    minChildren: 0, maxChildren: null, renamable: true,
    movable: {reorder: true, reparent: true},
  },
  sectionTypes: {document: {label: 'Document', content: {kind: 'document'}}},
  tree: {
    root: {
      key: 'root', type: 'document', label: 'Root',
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'none',
        minChildren: 0, maxChildren: null, renamable: true,
        movable: {reorder: false, reparent: false},
      },
      children: [],
    },
  },
});

function templateRecord(
  overrides: Partial<TemplateRecord> = {},
): TemplateRecord {
  return {
    templateId: MANIFEST.id,
    version: MANIFEST.version,
    scope: 'bucket',
    bucket: 'acme',
    status: 'published',
    label: MANIFEST.label,
    manifest: MANIFEST,
    manifestHash: 'hash',
    schemaVersion: 1,
    createdBy: 'ops',
    createdAt: '2026-12-06T09:00:00.000Z',
    publishedAt: '2026-12-06T09:00:00.000Z',
    ...overrides,
  };
}

function treeRecord(manifest = TREE_MANIFEST): TemplateRecord {
  return {
    templateId: manifest.id,
    version: manifest.version,
    scope: 'deployment',
    bucket: null,
    status: 'published',
    label: manifest.label,
    manifest,
    manifestHash: templateManifestHash(manifest),
    schemaVersion: 3,
    createdBy: 'ops',
    createdAt: '2026-12-06T09:00:00.000Z',
    publishedAt: '2026-12-06T09:00:00.000Z',
  };
}

function summary(template: TemplateRecord) {
  return {
    address: `acme/policies/${template.version}`,
    bucket: 'acme',
    createdAt: '2026-12-06T10:00:00.000Z',
    id: DOCUMENT_ID,
    key: `policies/${template.version}`,
    title: 'Controlled policy',
    updatedAt: '2026-12-06T10:00:00.000Z',
  };
}

let api: typeof import('../api.js');
let privateKey: CryptoKey;
let tempDir: string;
let httpServer: Server;
let baseUrl: string;

beforeAll(async () => {
  const keyPair = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  privateKey = keyPair.privateKey;

  tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-template-create-'));
  const keyFile = path.join(tempDir, 'public.pem');
  await writeFile(keyFile, await exportSPKI(keyPair.publicKey), 'utf8');

  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'jwt';
  process.env.AUTH_ISSUER = ISSUER;
  process.env.AUTH_AUDIENCE = AUDIENCE;
  process.env.AUTH_PUBLIC_KEY_FILE = keyFile;
  process.env.AUTH_SERVICE_TOKEN = SERVICE_TOKEN;
  delete process.env.AUTH_DISABLE_COLLECTION_ROUTES;

  vi.resetModules();
  api = await import('../api.js');
  const app = api.createApi(
    {closeConnections: vi.fn()} as never,
    {recordCreated: mocks.recordCreated} as never,
  );
  httpServer = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    httpServer.once('listening', resolve);
    httpServer.once('error', reject);
  });
  const address = httpServer.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Test server did not bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    httpServer.close((error) => (error ? reject(error) : resolve()));
  });
  await rm(tempDir, {force: true, recursive: true});
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookupDocument.mockResolvedValue(null);
  mocks.getTemplate.mockResolvedValue(templateRecord());
  mocks.latestPublishedVersion.mockResolvedValue(MANIFEST.version);
  mocks.getExactTemplate.mockResolvedValue(treeRecord(DEFAULT_TREE_MANIFEST));
  mocks.instantiateTree.mockImplementation(async ({
    bucket,
    id,
    key,
    template,
    title,
  }: {
    bucket: string;
    id: string;
    key: string;
    template: TemplateRecord;
    title: string;
  }) => ({
    document: {
      address: `${bucket}/${key}`,
      bucket,
      createdAt: '2026-12-06T10:00:00.000Z',
      id,
      key,
      title,
      updatedAt: '2026-12-06T10:00:00.000Z',
    },
    treeVersion: 1 as const,
    rootId: 'root-node',
    template: {
      id: template.templateId,
      version: template.version,
      manifestHash: template.manifestHash,
    },
    placementMap: {root: 'root-node'},
  }));
  mocks.createDocumentFromTemplate.mockImplementation(
    async ({
      bucket,
      id,
      key,
      template,
      title,
    }: {
      bucket: string;
      id: string;
      key: string;
      template: TemplateRecord;
      title: string;
    }) => ({
      address: `${bucket}/${key}`,
      bucket,
      createdAt: '2026-12-06T10:00:00.000Z',
      id,
      key,
      title,
      updatedAt: '2026-12-06T10:00:00.000Z',
    }),
  );
});

async function token(
  role: 'viewer' | 'commenter' | 'editor' | 'owner' = 'editor',
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    bucket: 'acme',
    color: '#2563eb',
    name: 'Ada Lovelace',
    prefix: 'policies/',
    role,
  })
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject('user_123')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(now + 60)
    .sign(privateKey);
}

function request(
  pathname: string,
  options: RequestInit = {},
): Promise<Response> {
  return fetch(`${baseUrl}${pathname}`, options);
}

function jsonHeaders(value: string): Record<string, string> {
  return {
    authorization: `Bearer ${value}`,
    'content-type': 'application/json',
  };
}

describe('POST documents from a template', () => {
  it('uses an exact explicitly pinned document version and builds the seeded state', async () => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        title: 'Controlled policy',
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
      }),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.latestPublishedVersion).not.toHaveBeenCalled();
    expect(mocks.getTemplate).toHaveBeenCalledWith(
      'controlled-policy',
      MANIFEST.version,
      {bucket: 'acme'},
    );
    expect(mocks.createDocumentFromTemplate).toHaveBeenCalledTimes(1);
    const input = mocks.createDocumentFromTemplate.mock
      .calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({
      bucket: 'acme',
      createdBy: 'user_123',
      createdByName: 'Ada Lovelace',
      key: 'policies/controlled-policy',
      title: 'Controlled policy',
      template: templateRecord(),
    });
    expect(input.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(input.blocks).toEqual([
      expect.objectContaining({
        ordinal: 0,
        positionKey: 'purpose',
      }),
      expect.objectContaining({
        ordinal: 1,
        positionKey: 'scope',
      }),
    ]);
    expect(input.sections).toEqual([]);
    expect(input.state).toBeInstanceOf(Uint8Array);
    expect(mocks.recordCreated).toHaveBeenCalledWith(
      input.id,
      input.state,
      expect.objectContaining({id: 'user_123', name: 'Ada Lovelace'}),
    );
    expect((await response.json()).address).toBe(
      'acme/policies/controlled-policy',
    );
  });

  it('pins an explicitly requested template version', async () => {
    mocks.getTemplate.mockResolvedValueOnce(
      templateRecord({
        version: '1.0.0',
        manifest: {...MANIFEST, version: '1.0.0'},
      }),
    );

    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        templateId: 'controlled-policy',
        templateVersion: '1.0.0',
        title: 'Pinned',
      }),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.latestPublishedVersion).not.toHaveBeenCalled();
    expect(mocks.getTemplate).toHaveBeenCalledWith(
      'controlled-policy',
      '1.0.0',
      {bucket: 'acme'},
    );
    expect(mocks.createDocumentFromTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        template: expect.objectContaining({version: '1.0.0'}),
      }),
    );
  });

  it('returns 404 for a template that is not visible in the bucket', async () => {
    // The DB layer applies visibility; another bucket's row reads as absent.
    mocks.getTemplate.mockResolvedValueOnce(null);

    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
        title: 'Cross bucket',
      }),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(404);
    expect((await response.json()).code).toBe('TemplateNotFound');
    expect(mocks.createDocumentFromTemplate).not.toHaveBeenCalled();
    expect(mocks.createDocumentRecord).not.toHaveBeenCalled();
  });

  it('requires an exact version whenever a template is named', async () => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({templateId: 'controlled-policy', title: 'Missing'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe('TreeTemplateVersionRequired');
    expect(mocks.getTemplate).not.toHaveBeenCalled();
    expect(mocks.latestPublishedVersion).not.toHaveBeenCalled();
  });

  it('requires an author for a service-token template create', async () => {
    const missing = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
        title: 'On behalf of',
      }),
      headers: jsonHeaders(SERVICE_TOKEN),
      method: 'POST',
    });

    expect(missing.status).toBe(422);
    expect((await missing.json()).code).toBe('AuthorRequired');
    expect(mocks.createDocumentFromTemplate).not.toHaveBeenCalled();

    const invalid = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        author: {id: 'user_456'},
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
        title: 'On behalf of',
      }),
      headers: jsonHeaders(SERVICE_TOKEN),
      method: 'POST',
    });
    expect(invalid.status).toBe(422);
  });

  it('records the service author on the document', async () => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        author: {id: 'user_456', name: 'Grace Hopper'},
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
        title: 'On behalf of',
      }),
      headers: jsonHeaders(SERVICE_TOKEN),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.createDocumentFromTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        createdBy: 'user_456',
        createdByName: 'Grace Hopper',
      }),
    );
    // History keeps the existing actor semantics for the service token.
    expect(mocks.recordCreated).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Uint8Array),
      expect.objectContaining({id: 'service-account'}),
    );
  });

  it('ignores body author for a non-service token', async () => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        author: {id: 'mallory', name: 'Mallory'},
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
        title: 'Ignored author',
      }),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.createDocumentFromTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        createdBy: 'user_123',
        createdByName: 'Ada Lovelace',
      }),
    );
  });

  it('applies the requested locale to the seeded content', async () => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        locale: 'ar',
        templateId: 'controlled-policy',
        templateVersion: MANIFEST.version,
        title: 'Arabic',
      }),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    const input = mocks.createDocumentFromTemplate.mock
      .calls[0]![0] as {state: Uint8Array};

    // Read the real seeded state rather than the seed mock used by the API.
    const {readStateAsJSON: realRead} = await vi.importActual<
      typeof import('../seed.js')
    >('../seed.js');
    const json = realRead(input.state);
    const heading = json.root.children[0] as unknown as {
      children: Array<{text?: string}>;
    };
    expect(heading.children[0]?.text).toBe('الغرض');
  });

  it('forwards schema-2 sections and block membership to persistence', async () => {
    mocks.getTemplate.mockResolvedValueOnce(
      templateRecord({
        version: SCHEMA2_MANIFEST.version,
        label: SCHEMA2_MANIFEST.label,
        manifest: SCHEMA2_MANIFEST,
        schemaVersion: 2,
      }),
    );
    mocks.latestPublishedVersion.mockResolvedValueOnce(
      SCHEMA2_MANIFEST.version,
    );

    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        templateId: 'controlled-policy',
        templateVersion: SCHEMA2_MANIFEST.version,
        title: 'Sectioned policy',
      }),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    const input = mocks.createDocumentFromTemplate.mock
      .calls[0]![0] as {
      sections: Array<{key: string; ordinal: number}>;
      blocks: Array<{
        positionKey: string;
        sectionKey: string | null;
        readonly: boolean;
      }>;
    };
    expect(input.sections.map((section) => [section.key, section.ordinal])).toEqual([
      ['finance', 0],
      ['legal', 1],
    ]);
    expect(
      input.blocks.map((block) => [
        block.positionKey,
        block.sectionKey,
        block.readonly,
      ]),
    ).toEqual([
      ['budget', 'finance', true],
      ['assumptions', 'finance', false],
      ['jurisdiction', 'legal', false],
    ]);
  });

  it('selects the configured exact default only for kind tree', async () => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        kind: 'tree', title: 'Project',
      }),
      headers: jsonHeaders(await token('owner')),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.getExactTemplate).toHaveBeenCalledWith(
      DEFAULT_TREE_MANIFEST.id,
      DEFAULT_TREE_MANIFEST.version,
      {statuses: ['published'], db: undefined},
    );
    expect(mocks.instantiateTree).toHaveBeenCalledWith(expect.objectContaining({
      template: treeRecord(DEFAULT_TREE_MANIFEST),
      includePlacements: undefined,
      owner: expect.objectContaining({id: 'user_123'}),
      actor: expect.objectContaining({id: 'user_123'}),
      bus: expect.anything(),
    }));
    expect(mocks.recordCreated).not.toHaveBeenCalled();
    expect(mocks.createDocumentRecord).not.toHaveBeenCalled();
    expect((await response.json()).placementMap).toEqual({root: 'root-node'});
  });

  it('lets an exact schema-3 pin imply tree kind and forwards selections and locale', async () => {
    mocks.getTemplate.mockResolvedValueOnce(treeRecord());

    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        templateId: TREE_MANIFEST.id,
        templateVersion: TREE_MANIFEST.version,
        title: 'Custom tree',
        locale: 'ar',
        includePlacements: ['notes'],
        excludePlacements: ['appendix'],
      }),
      headers: jsonHeaders(await token('owner')),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.latestPublishedVersion).not.toHaveBeenCalled();
    expect(mocks.getTemplate).toHaveBeenCalledWith(
      TREE_MANIFEST.id, TREE_MANIFEST.version, {bucket: 'acme'},
    );
    expect(mocks.instantiateTree).toHaveBeenCalledWith(expect.objectContaining({
      template: treeRecord(), locale: 'ar',
      includePlacements: ['notes'], excludePlacements: ['appendix'],
    }));
  });

  it.each([
    [{templateVersion: '1.0.0', title: 'Version only'}],
    [{templateId: 'controlled-policy', templateVersion: 'latest', title: 'Latest'}],
    [{templateId: 'controlled-policy', templateVersion: '^1.0.0', title: 'Range'}],
    [{kind: 'document', title: 'Wrong kind'}],
    [{kind: 'tree', templateId: 'controlled-policy', templateVersion: MANIFEST.version, title: 'Document mismatch'}],
    [{templateId: 'controlled-policy', templateVersion: MANIFEST.version, includePlacements: ['notes'], title: 'Tree-only field'}],
    [{templateId: 'controlled-policy', templateVersion: MANIFEST.version, excludePlacements: ['notes'], title: 'Tree-only exclude'}],
  ])('rejects invalid create references %#', async (body) => {
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify(body),
      headers: jsonHeaders(await token('owner')),
      method: 'POST',
    });

    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe('TreeTemplateReferenceInvalid');
    expect(mocks.instantiateTree).not.toHaveBeenCalled();
    expect(mocks.createDocumentRecord).not.toHaveBeenCalled();
  });

  it('rejects kind document for an explicit schema-3 pin', async () => {
    mocks.getTemplate.mockResolvedValueOnce(treeRecord());
    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({
        kind: 'document', templateId: TREE_MANIFEST.id,
        templateVersion: TREE_MANIFEST.version, title: 'Wrong tree kind',
      }),
      headers: jsonHeaders(await token('owner')),
      method: 'POST',
    });
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe('TreeTemplateReferenceInvalid');
  });

  it('keeps the empty-document path when no template is requested', async () => {
    mocks.createDocumentRecord.mockResolvedValueOnce(summary(templateRecord()));

    const response = await request('/api/buckets/acme/documents', {
      body: JSON.stringify({title: 'Empty'}),
      headers: jsonHeaders(await token()),
      method: 'POST',
    });

    expect(response.status).toBe(201);
    expect(mocks.createDocumentRecord).toHaveBeenCalledWith(
      expect.any(String),
      'acme',
      'policies/empty',
      'Empty',
      expect.any(Uint8Array),
    );
    expect(mocks.createDocumentFromTemplate).not.toHaveBeenCalled();
    expect(mocks.getTemplate).not.toHaveBeenCalled();
  });
});
