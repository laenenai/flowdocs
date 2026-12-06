import {generateKeyPair, SignJWT} from 'jose';
import {beforeAll, describe, expect, it} from 'vitest';

import {signDevToken} from './auth-dev.js';
import {
  AccessTokenError,
  createJwtVerifier,
  type AccessTokenVerifier,
} from './auth-jwt.js';
import {
  assertClaimsAccess,
  hasCapability,
  verifyAccessToken,
} from './auth.js';
import type {Capability, DocumentRole} from './auth-types.js';

const ISSUER = 'https://app.example.test';
const AUDIENCE = 'lexical-collab';
const DOCUMENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_DOCUMENT_ID = '22222222-2222-4222-8222-222222222222';

let verifier: AccessTokenVerifier;
let privateKey: CryptoKey;

beforeAll(async () => {
  const keyPair = await generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  privateKey = keyPair.privateKey;
  verifier = createJwtVerifier({
    audience: AUDIENCE,
    issuer: ISSUER,
    key: keyPair.publicKey,
  });
});

type TokenOverrides = {
  audience?: string;
  bucket?: string | null;
  documentId?: string | null;
  expiresAt?: number | null;
  issuer?: string;
  name?: string | null;
  prefix?: string | null;
  role?: string;
  subject?: string;
};

async function signToken(overrides: TokenOverrides = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const documentId =
    overrides.documentId === undefined ? DOCUMENT_ID : overrides.documentId;
  const name = overrides.name === undefined ? 'Ada Lovelace' : overrides.name;

  const claims: Record<string, unknown> = {
    color: '#2563eb',
    role: overrides.role ?? 'editor',
  };
  if (overrides.bucket !== null) {
    claims.bucket = overrides.bucket ?? 'acme';
  }
  if (overrides.prefix !== null) {
    claims.prefix = overrides.prefix ?? 'contracts/';
  }
  if (documentId !== null) {
    claims.doc = documentId;
  }
  if (name !== null) {
    claims.name = name;
  }

  let token = new SignJWT(claims)
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject(overrides.subject ?? 'user_123')
    .setIssuer(overrides.issuer ?? ISSUER)
    .setAudience(overrides.audience ?? AUDIENCE)
    .setIssuedAt(now)
    .setNotBefore(now - 1);

  if (overrides.expiresAt === null) {
    // Deliberately omit exp.
  } else {
    token = token.setExpirationTime(
      overrides.expiresAt ?? now + 60,
    );
  }

  return token.sign(privateKey);
}

function tamperSignature(token: string): string {
  const parts = token.split('.');
  const signature = parts[2];
  if (parts.length !== 3 || signature === undefined || signature === '') {
    throw new Error('Unexpected token shape');
  }
  const first = signature[0] === 'A' ? 'B' : 'A';
  parts[2] = `${first}${signature.slice(1)}`;
  return parts.join('.');
}

describe('createJwtVerifier', () => {
  it('accepts a valid document-scoped token and maps trusted claims', async () => {
    const token = await signToken({role: 'commenter'});

    await expect(verifier(token)).resolves.toEqual({
      actor: {id: 'user_123', name: 'Ada Lovelace', color: '#2563eb'},
      bucket: 'acme',
      documentId: DOCUMENT_ID,
      prefix: 'contracts/',
      role: 'commenter',
    });
  });

  it('accepts a scope token without a document claim', async () => {
    const token = await signToken({documentId: null});

    await expect(verifier(token)).resolves.toEqual({
      actor: {id: 'user_123', name: 'Ada Lovelace', color: '#2563eb'},
      bucket: 'acme',
      prefix: 'contracts/',
      role: 'editor',
    });
  });

  it.each([
    ['bucket', {bucket: null}],
    ['prefix', {prefix: null}],
  ] as const)('rejects a token missing %s', async (_label, overrides) => {
    const token = await signToken(overrides);
    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects a prefix that is not a folder boundary', async () => {
    const token = await signToken({prefix: 'contracts'});
    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects an expired token', async () => {
    const token = await signToken({
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });

    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects a token without an expiry', async () => {
    const token = await signToken({expiresAt: null});

    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects a token with the wrong audience', async () => {
    const token = await signToken({audience: 'some-other-service'});

    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects a token with the wrong issuer', async () => {
    const token = await signToken({issuer: 'https://evil.example.test'});

    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects a token with a tampered signature', async () => {
    const token = await signToken();

    await expect(verifier(tamperSignature(token))).rejects.toBeInstanceOf(
      AccessTokenError,
    );
  });

  it('returns 404 when a token does not cover the document', async () => {
    const token = await signToken({documentId: DOCUMENT_ID});
    const claims = await verifier(token);

    expect(() =>
      assertClaimsAccess(
        claims,
        {
          bucket: 'acme',
          id: OTHER_DOCUMENT_ID,
          key: 'contracts/other',
        },
        'read',
      ),
    ).toThrow(expect.objectContaining({code: 'NoSuchKey', status: 404}));
  });

  it('rejects an unknown role', async () => {
    const token = await signToken({role: 'admin'});

    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });

  it('rejects a missing actor name', async () => {
    const token = await signToken({name: null});

    await expect(verifier(token)).rejects.toBeInstanceOf(AccessTokenError);
  });
});

describe('role capability matrix', () => {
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
      it(`${role} ${expected[role][capability] ? 'has' : 'lacks'} ${capability}`, () => {
        const allowed = expected[role][capability];
        expect(hasCapability(role, capability)).toBe(allowed);

        const claims = {
          actor: {id: 'user_123', name: 'Ada Lovelace'},
          bucket: 'acme',
          documentId: DOCUMENT_ID,
          prefix: 'contracts/',
          role,
        };
        const location = {
          bucket: 'acme',
          id: DOCUMENT_ID,
          key: 'contracts/msa',
        };
        if (allowed) {
          expect(() =>
            assertClaimsAccess(claims, location, capability),
          ).not.toThrow();
        } else {
          expect(() =>
            assertClaimsAccess(claims, location, capability),
          ).toThrow('Insufficient permissions');
        }
      });
    }
  }
});

describe('dev tokens', () => {
  it('round-trips a document token with bucket and prefix', async () => {
    const token = await signDevToken({
      bucket: 'acme',
      documentId: DOCUMENT_ID,
      name: 'Alice',
      prefix: 'contracts/',
      role: 'commenter',
    });

    const claims = await verifyAccessToken(token);
    expect(claims.bucket).toBe('acme');
    expect(claims.prefix).toBe('contracts/');
    expect(claims.documentId).toBe(DOCUMENT_ID);
    expect(claims.role).toBe('commenter');
    expect(claims.actor.name).toBe('Alice');
  });

  it('round-trips a scope token without a document claim', async () => {
    const token = await signDevToken({
      bucket: 'acme',
      name: 'Alice',
      prefix: 'contracts/',
      role: 'editor',
    });

    const claims = await verifyAccessToken(token);
    expect(claims.bucket).toBe('acme');
    expect(claims.prefix).toBe('contracts/');
    expect(claims.documentId).toBeUndefined();
  });
});
