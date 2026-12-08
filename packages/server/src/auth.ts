import {createHash, timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';

import {createRemoteJWKSet, importSPKI} from 'jose';
import type {Request} from 'express';

import {DEV_ACTOR, getDevKeyPair} from './auth-dev.js';
import {createJwtVerifier, type AccessTokenVerifier} from './auth-jwt.js';
import type {
  AccessClaims,
  Actor,
  Capability,
  DocumentRole,
} from './auth-types.js';
import {getDocumentLocation} from './db.js';
import {env} from './env.js';
import {inScope, type DocumentAddress} from './scope.js';
import {AccessDeniedError, HttpError, NoSuchKeyError} from './types.js';

export type {
  AccessClaims,
  Actor,
  Capability,
  DocumentRole,
} from './auth-types.js';
export type {DocumentAddress} from './scope.js';
export {isDocumentRole} from './auth-types.js';

/**
 * Identity used when the app creates or lists documents through the
 * service-token API (JWT mode). Document-scoped tokens carry the human actor.
 */
export const SERVICE_ACTOR: Actor = {
  id: 'service-account',
  name: 'Service',
  color: '#475569',
};

export function getDevUser(): Actor {
  return {...DEV_ACTOR};
}

export function getAuthMode(): 'dev' | 'jwt' {
  return env.AUTH_MODE;
}

export function isDevAuthMode(): boolean {
  return env.AUTH_MODE === 'dev';
}

const CAPABILITIES: Record<DocumentRole, readonly Capability[]> = {
  viewer: ['read'],
  commenter: ['read', 'comment'],
  editor: ['read', 'comment', 'write'],
  reviewer: ['read', 'comment', 'review'],
  owner: ['read', 'comment', 'write', 'review', 'owner'],
};

export function hasCapability(
  role: DocumentRole,
  capability: Capability,
): boolean {
  return CAPABILITIES[role]?.includes(capability) ?? false;
}

function wildcardClaims(role: DocumentRole = 'owner'): AccessClaims {
  return {
    actor: getDevUser(),
    bucket: '',
    prefix: '',
    role,
    wildcard: true,
  };
}

/**
 * Applies bucket/prefix/document containment before the role matrix. Out of
 * scope is deliberately a 404 so a token cannot probe another bucket's ids.
 */
export function assertClaimsAccess(
  claims: AccessClaims,
  location: DocumentAddress,
  capability: Capability,
): void {
  if (
    claims.expiresAt !== undefined &&
    (!Number.isFinite(claims.expiresAt) || Date.now() >= claims.expiresAt)
  ) {
    throw new HttpError(401, 'Invalid or expired access token');
  }
  if (claims.wildcard !== true && !inScope(claims, location)) {
    throw new NoSuchKeyError();
  }
  if (!hasCapability(claims.role, capability)) {
    throw new HttpError(403, 'Insufficient permissions');
  }
}

export function extractBearerToken(req: Request): string | null {
  const value = req.headers.authorization;
  const header = Array.isArray(value) ? value[0] : value;
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

function hashToken(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time-ish comparison: both values are hashed to a fixed length
 * before `timingSafeEqual`, so token length is not compared byte by byte.
 */
function serviceTokensMatch(provided: string | null, expected: string): boolean {
  if (provided === null || expected === '') {
    return false;
  }
  return timingSafeEqual(hashToken(provided), hashToken(expected));
}

async function buildVerifier(): Promise<AccessTokenVerifier> {
  if (env.AUTH_MODE === 'dev') {
    const {publicKey} = await getDevKeyPair();
    return createJwtVerifier({
      audience: env.AUTH_AUDIENCE,
      issuer: env.AUTH_ISSUER,
      key: publicKey,
    });
  }

  if (env.AUTH_JWKS_URL !== '') {
    return createJwtVerifier({
      audience: env.AUTH_AUDIENCE,
      issuer: env.AUTH_ISSUER,
      key: createRemoteJWKSet(new URL(env.AUTH_JWKS_URL)),
    });
  }

  if (env.AUTH_PUBLIC_KEY_FILE !== '') {
    const pem = await readFile(env.AUTH_PUBLIC_KEY_FILE, 'utf8');
    const publicKey = await importSPKI(pem, 'Ed25519');
    return createJwtVerifier({
      audience: env.AUTH_AUDIENCE,
      issuer: env.AUTH_ISSUER,
      key: publicKey,
    });
  }

  // env.ts refuses to start in this state, but keep a fail-closed guard for
  // any future direct callers.
  throw new Error('No JWT verification key configured');
}

let verifierPromise: Promise<AccessTokenVerifier> | null = null;

function getVerifier(): Promise<AccessTokenVerifier> {
  verifierPromise ??= buildVerifier();
  return verifierPromise;
}

/** Verifies a bucket/prefix access token and maps it to trusted claims. */
export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  const verifier = await getVerifier();
  return verifier(token);
}

async function verifyTokenOrThrow(token: string): Promise<AccessClaims> {
  try {
    return await verifyAccessToken(token);
  } catch {
    throw new HttpError(401, 'Invalid or expired access token');
  }
}

/**
 * Authenticates a Hocuspocus connection. Dev mode accepts a missing token and
 * uses the owner wildcard; JWT mode always requires a valid token. A `doc`
 * claim must match the room; scope-only tokens are checked against the
 * document's current address by `authorizeCollaborationConnection`.
 */
export async function authenticateConnection(
  documentName: string,
  token: string | undefined,
): Promise<AccessClaims> {
  const bearer = typeof token === 'string' ? token.trim() : '';

  let claims: AccessClaims;
  if (env.AUTH_MODE === 'dev' && bearer === '') {
    claims = wildcardClaims();
  } else {
    if (bearer === '') {
      throw new Error('Authentication required');
    }
    try {
      claims = await verifyAccessToken(bearer);
    } catch {
      throw new Error('Invalid or expired access token');
    }
  }

  if (
    claims.documentId !== undefined &&
    claims.documentId !== documentName
  ) {
    throw new Error('Document not found');
  }
  if (!hasCapability(claims.role, 'read')) {
    throw new Error('Insufficient permissions');
  }
  return claims;
}

/**
 * The single REST authorization entry point. It extracts the bearer token,
 * verifies it, loads the document's current address, applies containment, and
 * enforces the requested capability. Actor identity always comes from claims.
 */
export async function requireDocumentAccess(
  req: Request,
  documentId: string,
  capability: Capability,
): Promise<AccessClaims> {
  const token = extractBearerToken(req);

  let claims: AccessClaims;
  if (env.AUTH_MODE === 'dev' && token === null) {
    claims = wildcardClaims();
  } else {
    if (token === null) {
      throw new HttpError(401, 'Authentication required');
    }
    claims = await verifyTokenOrThrow(token);
  }

  const location = await getDocumentLocation(documentId);
  if (location === null) {
    throw new NoSuchKeyError();
  }

  assertClaimsAccess(
    claims,
    {bucket: location.bucket, id: location.id, key: location.key},
    capability,
  );

  return claims;
}

export type RequestScope = {
  actor: Actor;
  bucket: string;
  prefix: string;
  role: DocumentRole;
  documentId?: string;
  wildcard: boolean;
  service: boolean;
  admin: boolean;
};

/**
 * Resolves the scope for collection routes and moves. The service token and
 * the dev wildcard are administrators; a JWT uses its own bucket and prefix
 * and can never widen them with a request parameter.
 */
export async function resolveScopeAccess(
  req: Request,
  requestedBucket?: string,
): Promise<RequestScope> {
  const token = extractBearerToken(req);

  if (token !== null && serviceTokensMatch(token, env.AUTH_SERVICE_TOKEN)) {
    return {
      actor: {...SERVICE_ACTOR},
      admin: true,
      bucket: requestedBucket ?? 'default',
      prefix: '',
      role: 'owner',
      service: true,
      wildcard: false,
    };
  }

  if (env.AUTH_MODE === 'dev' && token === null) {
    return {
      actor: getDevUser(),
      admin: true,
      bucket: requestedBucket ?? 'default',
      prefix: '',
      role: 'owner',
      service: false,
      wildcard: true,
    };
  }

  if (token === null) {
    throw new HttpError(401, 'Authentication required');
  }

  const claims = await verifyTokenOrThrow(token);
  if (claims.wildcard === true) {
    throw new HttpError(401, 'Invalid or expired access token');
  }
  if (claims.documentId !== undefined) {
    throw new AccessDeniedError(
      'Document tokens cannot list or create documents',
    );
  }
  if (
    requestedBucket !== undefined &&
    requestedBucket !== claims.bucket
  ) {
    throw new AccessDeniedError('Token is not valid for this bucket');
  }

  return {
    actor: claims.actor,
    admin: false,
    bucket: claims.bucket,
    prefix: claims.prefix,
    role: claims.role,
    service: false,
    wildcard: false,
  };
}

/**
 * Deprecated alias used by the flat collection routes until Task 7 replaces
 * them with `resolveScopeAccess`. Returns only the actor, as before.
 */
export async function requireCollectionAccess(req: Request): Promise<Actor> {
  return (await resolveScopeAccess(req)).actor;
}

/** Bucket administration is the service token or the dev wildcard only. */
export async function requireBucketAdmin(req: Request): Promise<RequestScope> {
  const scope = await resolveScopeAccess(req);
  if (!scope.admin) {
    throw new AccessDeniedError('Bucket administration requires the service token');
  }
  return scope;
}

/**
 * The only place to add per-document permission checks.
 * Kept for callers that only need existence; REST routes should use
 * `requireDocumentAccess` so capabilities are enforced.
 */
export async function assertDocumentExists(documentId: string): Promise<void> {
  if ((await getDocumentLocation(documentId)) === null) {
    throw new Error('Document not found');
  }
}
