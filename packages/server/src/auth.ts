import type {Request} from 'express';

import {
  extractBearerToken,
  verifyAccessToken,
  verifyRequestTokenOrThrow,
} from './auth-request.js';
import type {
  AccessClaims,
  Actor,
  Capability,
  DocumentRole,
} from './auth-types.js';
import {getDocumentLocation} from './db.js';
import {inScope, type DocumentAddress} from './scope.js';
import {requireTreeContentAccess} from './tree/content-access.js';
import {AccessDeniedError, HttpError, NoSuchKeyError} from './types.js';

export {extractBearerToken, verifyAccessToken} from './auth-request.js';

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
  if (!inScope(claims, location)) {
    throw new NoSuchKeyError();
  }
  if (!hasCapability(claims.role, capability)) {
    throw new HttpError(403, 'Insufficient permissions');
  }
}

/**
 * Authenticates a Hocuspocus connection. A token is always required. A `doc`
 * claim must match the room; scope-only tokens are checked against the
 * document's current address by `authorizeCollaborationConnection`.
 */
export async function authenticateConnection(
  documentName: string,
  token: string | undefined,
): Promise<AccessClaims> {
  const bearer = typeof token === 'string' ? token.trim() : '';
  if (bearer === '') {
    throw new Error('Authentication required');
  }

  let claims: AccessClaims;
  try {
    claims = await verifyAccessToken(bearer);
  } catch {
    throw new Error('Invalid or expired access token');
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
  return requireTreeContentAccess(req, documentId, capability);
}

export type RequestScope = {
  actor: Actor;
  bucket: string;
  prefix: string;
  role: DocumentRole;
  documentId?: string;
  service: boolean;
  admin: boolean;
  /** Full verified claims retained for recipient-bound collection filtering. */
  claims?: AccessClaims;
};

/**
 * Resolves the scope for collection routes and moves. A token is always
 * required; a JWT uses its own bucket and prefix and can never widen them with
 * a request parameter.
 */
export async function resolveScopeAccess(
  req: Request,
  requestedBucket?: string,
): Promise<RequestScope> {
  const token = extractBearerToken(req);

  if (token === null) {
    throw new HttpError(401, 'Authentication required');
  }

  const claims = await verifyRequestTokenOrThrow(token);
  if (claims.admin === true) {
    // A service admin token is bucket-administrative but not document-narrowed:
    // it may name the bucket it acts on. The independent privacy administrator
    // is the same verified service + admin claim combination enforced by
    // tree/privacy-routes.ts; ordinary owner tokens never qualify.
    return {
      actor: claims.actor,
      admin: true,
      bucket: requestedBucket ?? claims.bucket,
      prefix: '',
      role: claims.role,
      service: claims.service === true,
      claims,
    };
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
    service: claims.service === true,
    claims,
  };
}

/**
 * Deprecated alias used by the flat collection routes until Task 7 replaces
 * them with `resolveScopeAccess`. Returns only the actor, as before.
 */
export async function requireCollectionAccess(req: Request): Promise<Actor> {
  return (await resolveScopeAccess(req)).actor;
}

/** Bucket administration is a service-account token with the admin claim. */
export async function requireBucketAdmin(req: Request): Promise<RequestScope> {
  const scope = await resolveScopeAccess(req);
  if (!scope.admin) {
    throw new AccessDeniedError(
      'Bucket administration requires a service-account token with the admin claim.',
    );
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
