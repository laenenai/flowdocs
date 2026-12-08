import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';

import type {Request} from 'express';
import {OutgoingMessage} from '@hocuspocus/server';
import {exportSPKI, generateKeyPair, SignJWT} from 'jose';
import * as Y from 'yjs';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import type {
  AccessClaims,
  Capability,
  DocumentRole,
} from './auth-types.js';
import type {DocumentTemplateManifest} from './templates/types.js';

// Authorization helpers call documentExists after the token and capability
// checks. Mock it so these tests stay focused on security boundaries and do
// not require Postgres.
vi.mock('./db.js', () => ({
  documentExists: vi.fn(async () => true),
  getDocumentLocation: vi.fn(async (id: string) =>
    id === DOCUMENT_ID
      ? {bucket: 'acme', id, key: 'contracts/msa'}
      : {bucket: 'other', id, key: 'secret/other'},
  ),
  getDocumentState: vi.fn(async () => null),
  updateDocumentState: vi.fn(async () => undefined),
}));

const ISSUER = 'https://app.example.test';
const AUDIENCE = 'lexical-collab';
const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';
const SERVICE_TOKEN = 'test-service-token';

let auth: typeof import('./auth.js');
let authRequest: typeof import('./auth-request.js');
let collab: typeof import('./collab.js');
let privateKey: CryptoKey;
let tempDir: string;
let keyFile: string;

beforeAll(async () => {
  const keyPair = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  privateKey = keyPair.privateKey;

  tempDir = await mkdtemp(path.join(tmpdir(), 'lexical-auth-test-'));
  keyFile = path.join(tempDir, 'public.pem');
  await writeFile(keyFile, await exportSPKI(keyPair.publicKey), 'utf8');

  process.env.NODE_ENV = 'test';
  process.env.AUTH_MODE = 'jwt';
  process.env.AUTH_ISSUER = ISSUER;
  process.env.AUTH_AUDIENCE = AUDIENCE;
  process.env.AUTH_PUBLIC_KEY_FILE = keyFile;
  process.env.AUTH_SERVICE_TOKEN = SERVICE_TOKEN;
  delete process.env.AUTH_DISABLE_COLLECTION_ROUTES;

  vi.resetModules();
  auth = await import('./auth.js');
  authRequest = await import('./auth-request.js');
  collab = await import('./collab.js');
});

afterAll(async () => {
  await rm(tempDir, {force: true, recursive: true});
});

type TokenOverrides = {
  audience?: string | null;
  bucket?: string | null;
  documentId?: string | null;
  expiresAt?: number;
  issuer?: string | null;
  name?: string | null;
  prefix?: string | null;
  role?: string;
  subject?: string | null;
  templateRoles?: unknown;
};

async function signToken(overrides: TokenOverrides = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    color: '#2563eb',
    role: overrides.role ?? 'editor',
  };
  if (overrides.templateRoles !== undefined) {
    payload.templateRoles = overrides.templateRoles;
  }
  if (overrides.bucket !== null) {
    payload.bucket = overrides.bucket ?? 'acme';
  }
  if (overrides.prefix !== null) {
    payload.prefix = overrides.prefix ?? 'contracts/';
  }
  if (overrides.documentId !== null) {
    payload.doc = overrides.documentId ?? DOCUMENT_ID;
  }
  if (overrides.name !== null) {
    payload.name = overrides.name ?? 'Ada Lovelace';
  }

  let token = new SignJWT(payload).setProtectedHeader({
    alg: 'EdDSA',
    typ: 'JWT',
  });
  if (overrides.subject !== null) {
    token = token.setSubject(overrides.subject ?? 'user_123');
  }
  if (overrides.issuer !== null) {
    token = token.setIssuer(overrides.issuer ?? ISSUER);
  }
  if (overrides.audience !== null) {
    token = token.setAudience(overrides.audience ?? AUDIENCE);
  }
  token = token
    .setIssuedAt(now)
    .setNotBefore(now - 1)
    .setExpirationTime(overrides.expiresAt ?? now + 60);

  return token.sign(privateKey);
}

function fakeRequest(
  authorization?: string,
  headers: Record<string, string> = {},
): Request {
  return {
    headers: {
      ...(authorization === undefined ? {} : {authorization}),
      ...headers,
    },
  } as unknown as Request;
}

function tamperSignature(token: string): string {
  const parts = token.split('.');
  const signature = parts[2];
  if (parts.length !== 3 || signature === undefined || signature === '') {
    throw new Error('Unexpected token shape');
  }
  parts[2] = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
  return parts.join('.');
}

function unsignedToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({alg: 'none', typ: 'JWT'})}.${encode({
    aud: AUDIENCE,
    doc: DOCUMENT_ID,
    exp: now + 60,
    iss: ISSUER,
    name: 'Ada Lovelace',
    role: 'editor',
    sub: 'user_123',
  })}.`;
}

async function hmacToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    doc: DOCUMENT_ID,
    name: 'Ada Lovelace',
    role: 'editor',
  })
    .setProtectedHeader({alg: 'HS256', typ: 'JWT'})
    .setSubject('user_123')
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(new TextEncoder().encode('attacker-controlled-hmac-secret'));
}

async function expectStatus(
  promise: Promise<unknown>,
  status: number,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    // Module reset makes HttpError a separate class identity from the static
    // import; assert the stable shape instead.
    expect(error).toMatchObject({status});
    return;
  }
  throw new Error(`Expected an HttpError with status ${status}`);
}

function claimsFor(
  role: DocumentRole,
  documentId = DOCUMENT_ID,
): AccessClaims {
  return {
    actor: {id: 'user_123', name: 'Ada Lovelace'},
    bucket: 'acme',
    documentId,
    prefix: 'contracts/',
    role,
  };
}

function locationOf(documentId = DOCUMENT_ID) {
  return {
    bucket: 'acme',
    id: documentId,
    key: 'contracts/msa',
  };
}

describe('JWT-mode REST boundaries', () => {
  it('rejects a missing token with 401', async () => {
    await expectStatus(
      auth.requireDocumentAccess(fakeRequest(), DOCUMENT_ID, 'read'),
      401,
    );
  });

  it('rejects invalid signatures with 401', async () => {
    const token = await signToken();
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${tamperSignature(token)}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('rejects wrong issuer with 401', async () => {
    const token = await signToken({issuer: 'https://evil.example.test'});
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('rejects wrong audience with 401', async () => {
    const token = await signToken({audience: 'other-service'});
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('rejects expired tokens with 401', async () => {
    const token = await signToken({
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('returns 404 for document A on document B (no cross-bucket probing)', async () => {
    const token = await signToken({documentId: DOCUMENT_ID});
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        OTHER_DOCUMENT_ID,
        'read',
      ),
      404,
    );
  });

  it('returns 404 for a scope token outside its bucket', async () => {
    const token = await signToken({bucket: 'other', documentId: null});
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      404,
    );
  });

  it('rejects the service token on document content routes', async () => {
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${SERVICE_TOKEN}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it.each([
    ['subject', {subject: null}],
    ['bucket', {bucket: null}],
    ['prefix', {prefix: null}],
    ['issuer', {issuer: null}],
    ['audience', {audience: null}],
  ] as const)('rejects a token missing %s', async (_label, overrides) => {
    const token = await signToken(overrides);
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('accepts a scope token without a doc claim on a contained document', async () => {
    const token = await signToken({documentId: null});
    const claims = await auth.requireDocumentAccess(
      fakeRequest(`Bearer ${token}`),
      DOCUMENT_ID,
      'read',
    );
    expect(claims.documentId).toBeUndefined();
  });

  it('rejects malformed templateRoles claims with 401', async () => {
    const token = await signToken({
      templateRoles: {'controlled-policy': ['Finance Reviewer']},
    });
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('rejects an alg=none token with 401', async () => {
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${unsignedToken()}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('rejects an HMAC-signed token with 401', async () => {
    const token = await hmacToken();
    await expectStatus(
      auth.requireDocumentAccess(
        fakeRequest(`Bearer ${token}`),
        DOCUMENT_ID,
        'read',
      ),
      401,
    );
  });

  it('uses claim identity and ignores X-Actor-* headers', async () => {
    const token = await signToken();
    const claims = await auth.requireDocumentAccess(
      fakeRequest(`Bearer ${token}`, {
        'x-actor-color': '#ff0000',
        'x-actor-id': 'mallory',
        'x-actor-name': 'Mallory',
      }),
      DOCUMENT_ID,
      'read',
    );

    expect(claims.actor).toEqual({
      id: 'user_123',
      name: 'Ada Lovelace',
      color: '#2563eb',
    });
  });
});

describe('JWT-mode collection service token', () => {
  it('accepts the configured service token', async () => {
    const actor = await auth.requireCollectionAccess(
      fakeRequest(`Bearer ${SERVICE_TOKEN}`),
    );
    expect(actor.id).toBe('service-account');
  });

  it('rejects a wrong service token with 401', async () => {
    await expectStatus(
      auth.requireCollectionAccess(fakeRequest('Bearer wrong-token')),
      401,
    );
  });

  it('rejects a missing/empty service token with 401', async () => {
    await expectStatus(auth.requireCollectionAccess(fakeRequest()), 401);
    await expectStatus(
      auth.requireCollectionAccess(fakeRequest('Bearer ')),
      401,
    );
  });
});

describe('route capability matrix', () => {
  const expected: Record<DocumentRole, Record<Capability, boolean>> = {
    viewer: {comment: false, owner: false, read: true, review: false, write: false},
    commenter: {comment: true, owner: false, read: true, review: false, write: false},
    editor: {comment: true, owner: false, read: true, review: false, write: true},
    reviewer: {comment: true, owner: false, read: true, review: true, write: false},
    owner: {comment: true, owner: true, read: true, review: true, write: true},
  };

  for (const role of Object.keys(expected) as DocumentRole[]) {
    for (const capability of [
      'read',
      'comment',
      'write',
      'review',
      'owner',
    ] as Capability[]) {
      it(`${role} ${expected[role][capability] ? 'can' : 'cannot'} ${capability}`, () => {
        const claims = claimsFor(role);
        if (expected[role][capability]) {
          expect(() =>
            auth.assertClaimsAccess(claims, locationOf(), capability),
          ).not.toThrow();
        } else {
          expect(() =>
            auth.assertClaimsAccess(claims, locationOf(), capability),
          ).toThrow('Insufficient permissions');
        }
      });
    }
  }

  it('document A claims cannot authorize any capability on document B', () => {
    for (const role of Object.keys(expected) as DocumentRole[]) {
      for (const capability of [
        'read',
        'comment',
        'write',
        'owner',
      ] as Capability[]) {
        expect(() =>
          auth.assertClaimsAccess(
            claimsFor(role),
            locationOf(OTHER_DOCUMENT_ID),
            capability,
          ),
        ).toThrow(expect.objectContaining({code: 'NoSuchKey', status: 404}));
      }
    }
  });
});

describe('api.ts route capability audit', () => {
  it('every /api/documents/:id route enforces its expected capability', async () => {
    const expected = new Map<string, Capability>([
      ['GET /api/documents/:id', 'read'],
      ['GET /api/documents/:id/access', 'read'],
      ['PATCH /api/documents/:id', 'owner'],
      ['DELETE /api/documents/:id', 'owner'],
      ['POST /api/documents/:id/assets', 'write'],
      ['GET /api/documents/:id/assets/:assetId', 'read'],
      ['DELETE /api/documents/:id/assets/:assetId', 'write'],
      ['GET /api/documents/:id/markdown', 'read'],
      ['PUT /api/documents/:id/markdown', 'write'],
      ['GET /api/documents/:id/blocks', 'read'],
      ['GET /api/documents/:id/blocks/:blockId', 'read'],
      ['GET /api/documents/:id/blocks/:blockId/markdown', 'read'],
      ['PUT /api/documents/:id/blocks/:blockId/markdown', 'write'],
      ['POST /api/documents/:id/blocks', 'write'],
      ['DELETE /api/documents/:id/blocks/:blockId', 'write'],
      ['GET /api/documents/:id/translations', 'read'],
      ['GET /api/documents/:id/translations/:language', 'read'],
      ['POST /api/documents/:id/translations/:language', 'write'],
      ['DELETE /api/documents/:id/translations/:language', 'write'],
      ['GET /api/documents/:id/search', 'read'],
      ['GET /api/documents/:id/comments', 'read'],
      ['POST /api/documents/:id/comments', 'comment'],
      ['GET /api/documents/:id/comments/:threadId/replies', 'read'],
      ['POST /api/documents/:id/comments/:threadId/replies', 'comment'],
      ['PATCH /api/documents/:id/comments/:threadId', 'comment'],
      ['DELETE /api/documents/:id/comments/:threadId', 'comment'],
      ['GET /api/documents/:id/history', 'read'],
      ['GET /api/documents/:id/history/:versionId', 'read'],
      ['POST /api/documents/:id/history/:versionId/restore', 'write'],
      ['POST /api/documents/:id/move', 'owner'],
    ]);

    const source = await readFile(new URL('./api.ts', import.meta.url), 'utf8');
    const matches = [
      ...source.matchAll(
        /app\.(get|post|put|patch|delete)\(\s*'(\/api\/documents\/:id[^']*)'/g,
      ),
    ];
    const routes = matches.map((match, index) => {
      const start = match.index ?? 0;
      const end = matches[index + 1]?.index ?? source.length;
      return {
        block: source.slice(start, end),
        key: `${match[1]!.toUpperCase()} ${match[2]!}`,
      };
    });

    const found = new Set(routes.map((route) => route.key));
    for (const [key, capability] of expected) {
      expect(found.has(key), `missing audited route ${key}`).toBe(true);
    }
    expect(routes.length, 'all document routes must be audited').toBe(
      expected.size,
    );

    const sectionBlockRoutes = new Set([
      'PUT /api/documents/:id/blocks/:blockId/markdown',
      'DELETE /api/documents/:id/blocks/:blockId',
    ]);
    const sectionThreadRoutes = new Set([
      'POST /api/documents/:id/comments/:threadId/replies',
      'PATCH /api/documents/:id/comments/:threadId',
      'DELETE /api/documents/:id/comments/:threadId',
    ]);

    for (const route of routes) {
      const capability = expected.get(route.key);
      if (capability === undefined) {
        continue;
      }
      if (route.key === 'POST /api/documents/:id/move') {
        expect(route.block).toContain('scopeContains(scope, source)');
        expect(route.block).toContain("hasCapability(scope.role, 'owner')");
        expect(route.block).toContain('moveDocumentRecord(');
        continue;
      }
      if (sectionBlockRoutes.has(route.key)) {
        expect(
          route.block,
          `${route.key} must call requireBlockAccess(..., '${capability}')`,
        ).toContain(`requireBlockAccess(`);
        expect(route.block).toContain(`'${capability}'`);
        continue;
      }
      if (sectionThreadRoutes.has(route.key)) {
        expect(
          route.block,
          `${route.key} must call requireThreadAccess(..., '${capability}')`,
        ).toContain(`requireThreadAccess(`);
        expect(route.block).toContain(`'${capability}'`);
        continue;
      }
      expect(
        route.block,
        `${route.key} must call requireDocumentAccess(req, id, '${capability}')`,
      ).toContain(`requireDocumentAccess(req, id, '${capability}')`);
    }
  });
});

describe('Hocuspocus authorization', () => {
  const sectionManifest: DocumentTemplateManifest = {
    schema: 2,
    id: 'controlled-policy',
    version: '2.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy'},
    workflow: {id: 'flowdoc/single-review', version: 1},
    sections: [
      {key: 'finance', label: {en: 'Finance'}},
      {key: 'legal', label: {en: 'Legal'}},
    ],
    acl: {
      'finance-reviewer': {
        label: {en: 'Finance reviewer'},
        sections: {finance: ['read', 'comment', 'write', 'review']},
      },
      'finance-reader': {
        label: {en: 'Finance reader'},
        sections: {finance: ['read']},
      },
    },
    blocks: [],
    checks: [],
  };

  async function withPinnedTemplate() {
    return {manifest: sectionManifest, templateId: 'controlled-policy'};
  }

  it('rejects a missing token', async () => {
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        undefined,
        {readOnly: false},
        async () => locationOf(),
      ),
    ).rejects.toThrow('Authentication required');
  });

  it('rejects a token for a different document', async () => {
    const token = await signToken({documentId: OTHER_DOCUMENT_ID});
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        token,
        {readOnly: false},
        async () => locationOf(),
      ),
    ).rejects.toThrow('Document not found');
  });

  it('rejects unknown documents', async () => {
    const token = await signToken();
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        token,
        {readOnly: false},
        async () => null,
      ),
    ).rejects.toThrow('Document not found');
  });

  it('accepts a scope token whose prefix contains the current address', async () => {
    const token = await signToken({documentId: null});
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        token,
        {readOnly: false},
        async () => locationOf(),
      ),
    ).resolves.toMatchObject({role: 'editor'});
  });

  it('rejects a scope token after the document moved out of its prefix', async () => {
    const token = await signToken({documentId: null});
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        token,
        {readOnly: false},
        async () => ({
          bucket: 'acme',
          id: DOCUMENT_ID,
          key: 'archive/msa',
        }),
      ),
    ).rejects.toThrow('Document not found');
  });

  it('rejects the service token on Hocuspocus', async () => {
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        SERVICE_TOKEN,
        {readOnly: false},
        async () => locationOf(),
      ),
    ).rejects.toThrow('Invalid or expired access token');
  });

  it.each([
    ['viewer', true],
    ['commenter', true],
    ['editor', false],
    ['owner', false],
  ] as const)('sets readOnly=%s for %s connections', async (role, readOnly) => {
    const token = await signToken({role});
    const connectionConfig = {readOnly: false};
    const context = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      connectionConfig,
      async () => locationOf(),
      async () => null,
    );

    expect(connectionConfig.readOnly).toBe(readOnly);
    expect(context.role).toBe(role);
    expect(context.user.name).toBe('Ada Lovelace');
  });

  it('does not mark an authorized client collaboration context as internal', async () => {
    const token = await signToken({role: 'editor'});
    const context = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      {readOnly: false},
      async () => locationOf(),
      async () => null,
    );

    expect(authRequest.isInternalOperationContext(context)).toBe(false);
    expect(authRequest.isInternalOperationContext({user: context.user})).toBe(false);
  });

  it('revalidates an expired client context before Replace-All', async () => {
    const context = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      await signToken({role: 'editor'}),
      {readOnly: false},
      async () => locationOf(),
      async () => null,
    );
    context.access = {...context.access, expiresAt: Date.now() - 1};
    const configuration = collab.buildCollaborationServerConfiguration({record: vi.fn()} as never);
    const sendStateless = vi.fn();

    await expect(configuration.onStateless!({
      documentName: DOCUMENT_ID,
      document: new Y.Doc(),
      connection: {context, sendStateless},
      payload: JSON.stringify({
        type: 'flowdoc.replace-all',
        operationId: 'expired-connection',
        edits: [{
          nodeKey: 'node-a', blockId: 'block-a', textIndex: 0,
          start: 0, end: 1, expected: 'x', replacement: 'y',
        }],
      }),
    } as never)).rejects.toMatchObject({status: 401});
    expect(sendStateless).not.toHaveBeenCalled();
  });

  it('revalidates an expired client context before applying a live update', async () => {
    const context = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      await signToken({role: 'editor'}),
      {readOnly: false},
      async () => locationOf(),
      async () => null,
    );
    context.access = {...context.access, expiresAt: Date.now() - 1};
    const sender = new Y.Doc();
    sender.getText('body').insert(0, 'x');
    const update = new OutgoingMessage(DOCUMENT_ID)
      .createSyncMessage()
      .writeUpdate(Y.encodeStateAsUpdate(sender))
      .toUint8Array();
    const configuration = collab.buildCollaborationServerConfiguration({record: vi.fn()} as never);

    await expect(configuration.beforeHandleMessage!({
      documentName: DOCUMENT_ID,
      document: new Y.Doc(),
      context,
      update,
      connection: {context},
    } as never)).rejects.toMatchObject({status: 401});
  });

  it('reauthenticates token sync instead of returning the previous client context', async () => {
    const first = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      await signToken({role: 'editor'}),
      {readOnly: false},
      async () => locationOf(),
      async () => null,
    );
    const configuration = collab.buildCollaborationServerConfiguration({record: vi.fn()} as never);

    await expect(configuration.onTokenSync!({
      documentName: DOCUMENT_ID,
      token: 'not-a-valid-token',
      connectionConfig: {readOnly: false},
      socketId: 'same-connection',
      connection: {context: first},
    } as never)).rejects.toMatchObject({
      // The client distinguishes a rejected refresh by this reason, so the
      // generic reauthorization error is reported in the structured shape.
      reason: collab.TOKEN_SYNC_UNAUTHORIZED_REASON,
      code: 4401,
    });
  });

  it('creates a fresh bounded connection identity on every provider authentication', async () => {
    const token = await signToken({expiresAt: Math.floor(Date.now() / 1000) + 900});
    const configA = {readOnly: false};
    const configB = {readOnly: false};
    const first = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID, token, configA, async () => locationOf(), async () => null,
    );
    const second = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID, token, configB, async () => locationOf(), async () => null,
    );
    expect(first.connectionId).toEqual(expect.any(String));
    expect(second.connectionId).toEqual(expect.any(String));
    expect(second.connectionId).not.toBe(first.connectionId);
    expect(first.connectionDeadline).toBeLessThanOrEqual(first.admittedAt + 900_000);
    expect(first.connectionDeadline).toBe(first.access.expiresAt);
  });

  it('does not extend the hard connection lifetime during same-socket token sync', async () => {
    const admittedAt = Date.now() - 5 * 60 * 1_000;
    const first = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID, await signToken({expiresAt: Math.floor(Date.now() / 1000) + 900}),
      {readOnly: false}, async () => locationOf(), async () => null,
      {now: () => admittedAt},
    );
    const configuration = collab.buildCollaborationServerConfiguration({record: vi.fn()} as never);
    const refreshed = await configuration.onTokenSync!({
      documentName: DOCUMENT_ID,
      token: await signToken({expiresAt: Math.floor(Date.now() / 1000) + 900}),
      connectionConfig: {readOnly: false},
      socketId: 'same-connection',
      connection: {context: first},
    } as never);
    expect(refreshed.admittedAt).toBe(admittedAt);
    expect(refreshed.connectionDeadline).toBe(first.connectionDeadline);
    expect(refreshed.connectionDeadline).toBeLessThan(Date.now() + 900_000);
  });

  it('grants a writable connection to a viewer with a section write grant', async () => {
    const token = await signToken({
      role: 'viewer',
      templateRoles: {'controlled-policy': ['finance-reviewer']},
    });
    const connectionConfig = {readOnly: false};
    const context = await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      connectionConfig,
      async () => locationOf(),
      withPinnedTemplate,
    );

    expect(connectionConfig.readOnly).toBe(false);
    expect(context.role).toBe('viewer');
  });

  it('keeps a viewer read-only when the named role grants no write', async () => {
    const token = await signToken({
      role: 'viewer',
      templateRoles: {'controlled-policy': ['finance-reader']},
    });
    const connectionConfig = {readOnly: false};
    await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      connectionConfig,
      async () => locationOf(),
      withPinnedTemplate,
    );

    expect(connectionConfig.readOnly).toBe(true);
  });

  it('ignores grants for a template other than the pinned template', async () => {
    const token = await signToken({
      role: 'viewer',
      templateRoles: {'another-template': ['finance-reviewer']},
    });
    const connectionConfig = {readOnly: false};
    await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      connectionConfig,
      async () => locationOf(),
      withPinnedTemplate,
    );

    expect(connectionConfig.readOnly).toBe(true);
  });

  it('fails closed to read-only when the pinned template is missing', async () => {
    const token = await signToken({
      role: 'viewer',
      templateRoles: {'controlled-policy': ['finance-reviewer']},
    });
    const connectionConfig = {readOnly: false};
    await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      connectionConfig,
      async () => locationOf(),
      async () => null,
    );

    expect(connectionConfig.readOnly).toBe(true);
  });

  it('fails closed to read-only when the template cannot be loaded', async () => {
    const token = await signToken({
      role: 'commenter',
      templateRoles: {'controlled-policy': ['finance-reviewer']},
    });
    const connectionConfig = {readOnly: false};
    await expect(
      collab.authorizeCollaborationConnection(
        DOCUMENT_ID,
        token,
        connectionConfig,
        async () => locationOf(),
        async () => {
          throw new Error('template unavailable');
        },
      ),
    ).resolves.toMatchObject({role: 'commenter'});

    expect(connectionConfig.readOnly).toBe(true);
  });

  it('keeps base writers writable without resolving template grants', async () => {
    const token = await signToken({role: 'editor'});
    const connectionConfig = {readOnly: false};
    await collab.authorizeCollaborationConnection(
      DOCUMENT_ID,
      token,
      connectionConfig,
      async () => locationOf(),
      async () => {
        throw new Error('must not load the template for a base writer');
      },
    );

    expect(connectionConfig.readOnly).toBe(false);
  });
});

describe('production startup boundaries', () => {
  function runEnv(
    env: Record<string, string | undefined>,
  ): ReturnType<typeof spawnSync> {
    const code =
      "import('./src/env.ts').then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); })";
    return spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', code],
      {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        env: {...process.env, ...env},
      },
    );
  }

  function baseEnv(): Record<string, string> {
    return {
      AUTH_AUDIENCE: AUDIENCE,
      AUTH_ISSUER: ISSUER,
      AUTH_MODE: 'jwt',
      AUTH_PUBLIC_KEY_FILE: keyFile,
      NODE_ENV: 'test',
    };
  }

  it('defaults to jwt when AUTH_MODE is unset', () => {
    // Empty string prevents dotenv from filling in the local root .env while
    // still exercising readAuthMode's "no explicit mode" branch.
    const result = runEnv({
      AUTH_AUDIENCE: AUDIENCE,
      AUTH_DISABLE_COLLECTION_ROUTES: '',
      AUTH_ISSUER: ISSUER,
      AUTH_JWKS_URL: '',
      AUTH_MODE: '',
      AUTH_PUBLIC_KEY_FILE: '',
      AUTH_SERVICE_TOKEN: '',
    });
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'AUTH_JWKS_URL or AUTH_PUBLIC_KEY_FILE is required',
    );
  });

  it('rejects AUTH_MODE=dev in production', () => {
    const result = runEnv({
      ...baseEnv(),
      AUTH_MODE: 'dev',
      NODE_ENV: 'production',
    });
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'AUTH_MODE=dev is not allowed when NODE_ENV=production',
    );
  });

  it('rejects jwt mode without AUTH_SERVICE_TOKEN', () => {
    const result = runEnv({
      ...baseEnv(),
      AUTH_DISABLE_COLLECTION_ROUTES: '',
      AUTH_JWKS_URL: '',
      AUTH_SERVICE_TOKEN: '',
    });
    expect(result.status).not.toBe(0);
    expect(String(result.stderr)).toContain(
      'AUTH_SERVICE_TOKEN is required when AUTH_MODE=jwt',
    );
  });

  it('allows jwt mode without a service token when collection routes are disabled', () => {
    const result = runEnv({
      ...baseEnv(),
      AUTH_DISABLE_COLLECTION_ROUTES: 'true',
      AUTH_JWKS_URL: '',
      AUTH_SERVICE_TOKEN: '',
    });
    expect(result.status).toBe(0);
  });
});
