import {readFile} from 'node:fs/promises';

import {createRemoteJWKSet, importSPKI} from 'jose';
import type {Request} from 'express';

import {DEV_ACTOR, getDevKeyPair} from './auth-dev.js';
import {createJwtVerifier, type AccessTokenVerifier} from './auth-jwt.js';
import type {AccessClaims, Actor, DocumentRole} from './auth-types.js';
import {env} from './env.js';
import {HttpError} from './types.js';

// Identity-based marker: only the exact objects created by
// internalOperationContext are trusted. A verified token or dev wildcard actor
// is a plain object, so no claim or clone can forge membership.
const INTERNAL_OPERATION_CONTEXTS = new WeakSet<object>();
const INTERNAL_OPERATION_ACTORS = new WeakSet<object>();

export type InternalOperationContext = {user: Actor} & Record<string, unknown>;

/**
 * Marks a server-created direct-operation context; the marker is never
 * exported. `extras` carries server-owned context such as `skipHistory`; it
 * is copied into the same identity-marked object, so a claim or a clone can
 * never inherit the marker.
 */
export function internalOperationContext(
  actor: Actor,
  extras: Record<string, unknown> = {},
): InternalOperationContext {
  const user = {...actor};
  const context: InternalOperationContext = {...extras, user};
  INTERNAL_OPERATION_CONTEXTS.add(context);
  INTERNAL_OPERATION_ACTORS.add(user);
  return context;
}

export function isInternalOperationContext(context: unknown): boolean {
  return context !== null && typeof context === 'object' &&
    INTERNAL_OPERATION_CONTEXTS.has(context);
}

/**
 * For server-only operational entry points (legacy migration) that authenticate
 * an actor rather than a Hocuspocus connection context. The actor must be the
 * exact object created by internalOperationContext, never a copied claim actor.
 */
export function isInternalOperationActor(actor: unknown): boolean {
  return actor !== null && typeof actor === 'object' &&
    INTERNAL_OPERATION_ACTORS.has(actor);
}

/** Extracts a bearer credential without accepting identity from other headers. */
export function extractBearerToken(req: Request): string | null {
  const value = req.headers.authorization;
  const header = Array.isArray(value) ? value[0] : value;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export function wildcardClaims(role: DocumentRole = 'owner'): AccessClaims {
  return {
    // Dev wildcard connections are normal client connections: their actor is a
    // plain claim actor and must revalidate like any other admission.
    actor: {...DEV_ACTOR},
    bucket: '',
    prefix: '',
    role,
    wildcard: true,
  };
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
  throw new Error('No JWT verification key configured');
}

/**
 * Startup assertion for key-file mode: read and parse the configured key now
 * so a missing, unreadable, or non-Ed25519 key fails before any listener
 * opens. JWKS mode returns immediately; readiness probes reachability.
 */
export async function assertAuthVerifierConfigured(): Promise<void> {
  if (env.AUTH_JWKS_URL !== '') {
    return;
  }
  const pem = await readFile(env.AUTH_PUBLIC_KEY_FILE, 'utf8');
  await importSPKI(pem, 'Ed25519');
}

let verifierPromise: Promise<AccessTokenVerifier> | null = null;

function getVerifier(): Promise<AccessTokenVerifier> {
  verifierPromise ??= buildVerifier();
  return verifierPromise;
}

export async function verifyAccessToken(token: string): Promise<AccessClaims> {
  // Return verified claims unchanged. A client-origin collaboration context is
  // never an internal operation, even when a trusted REST service forwards the
  // actor into a direct connection.
  return (await getVerifier())(token);
}

export async function verifyRequestTokenOrThrow(token: string): Promise<AccessClaims> {
  try {
    return await verifyAccessToken(token);
  } catch {
    throw new HttpError(401, 'Invalid or expired access token');
  }
}

/** Authenticates a REST request; resource authorization is deliberately separate. */
export async function authenticateRequest(req: Request): Promise<AccessClaims> {
  const token = extractBearerToken(req);
  if (env.AUTH_MODE === 'dev' && token === null) return wildcardClaims();
  if (token === null) throw new HttpError(401, 'Authentication required');
  return verifyRequestTokenOrThrow(token);
}
