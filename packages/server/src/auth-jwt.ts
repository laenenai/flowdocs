import {jwtVerify, type JWTVerifyGetKey} from 'jose';

import {
  isDocumentRole,
  type AccessClaims,
  type Actor,
  type DocumentRole,
  type TreeGrant,
} from './auth-types.js';
import {
  assertNoLegacyTreeGrantAliases,
  parseNodeRoleGrants,
  parseTreeGrants,
  TREE_GRANT_LIMITS,
} from './tree/claims.js';
import {
  validateBucketName,
  validateTokenPrefix,
} from './scope.js';

export type AccessTokenVerifier = (token: string) => Promise<AccessClaims>;

export type JwtVerifierOptions = {
  /** Expected `iss` claim. */
  issuer: string;
  /** Expected `aud` claim. */
  audience: string;
  /**
   * A public key, a remote JWKS resolver, or key material for the signature.
   * Tests inject an in-memory Ed25519 public key.
   */
  key: CryptoKey | Uint8Array | JWTVerifyGetKey;
  /** Small clock skew allowed for `exp`/`nbf`. Defaults to 5 seconds. */
  clockToleranceSeconds?: number;
};

export class AccessTokenError extends Error {
  constructor(message = 'Invalid or expired access token') {
    super(message);
    this.name = 'AccessTokenError';
  }
}

function readString(
  payload: Record<string, unknown>,
  name: string,
  maxLength: number,
): string {
  const value = payload[name];
  if (typeof value !== 'string') {
    throw new AccessTokenError();
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > maxLength) {
    throw new AccessTokenError();
  }
  return trimmed;
}

function readOptionalString(
  payload: Record<string, unknown>,
  name: string,
  maxLength: number,
): string | undefined {
  const value = payload[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new AccessTokenError();
  }
  return value;
}

function readScopeString(
  payload: Record<string, unknown>,
  name: string,
  maxLength: number,
): string {
  const value = payload[name];
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new AccessTokenError();
  }
  return value;
}

/**
 * Reads a boolean authorization flag. Absent is allowed; present-but-not-boolean
 * (including `null` or a stringified `"true"`) is an invalid token.
 */
function readOptionalBoolean(
  payload: Record<string, unknown>,
  name: string,
): boolean | undefined {
  const value = payload[name];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new AccessTokenError();
  }
  return value;
}

/**
 * Rejects auth claims removed with dev mode and malformed privilege flags.
 * A legacy `wildcard` claim must never be accepted; `service`/`admin` must be
 * booleans, and `admin` requires `service`.
 */
export function assertNoLegacyAuthClaims(
  payload: Record<string, unknown>,
): void {
  if (payload.wildcard !== undefined) {
    throw new AccessTokenError();
  }
  for (const name of ['service', 'admin'] as const) {
    const value = payload[name];
    if (value !== undefined && typeof value !== 'boolean') {
      throw new AccessTokenError();
    }
  }
  if (payload.admin === true && payload.service !== true) {
    throw new AccessTokenError();
  }
}

function toAccessClaims(
  payload: Record<string, unknown>,
  clockToleranceSeconds: number,
): AccessClaims {
  assertNoLegacyAuthClaims(payload);
  // `jwtVerify` validates iss/aud/exp/nbf and the signature. Our contract also
  // requires these scope and identity claims. Fail closed when any of them are
  // missing or malformed; there is no compatibility window for flat tokens.
  if (
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp) ||
    (payload.nbf !== undefined &&
      (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf))) ||
    (payload.iat !== undefined &&
      (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)))
  ) {
    throw new AccessTokenError();
  }

  const now = Math.floor(Date.now() / 1000);
  const lifetimeStart = payload.iat ?? now;
  if (
    typeof lifetimeStart !== 'number' ||
    lifetimeStart > now + clockToleranceSeconds ||
    payload.exp < lifetimeStart ||
    payload.exp - lifetimeStart > TREE_GRANT_LIMITS.maxTokenSeconds ||
    payload.exp - now > TREE_GRANT_LIMITS.maxTokenSeconds
  ) {
    throw new AccessTokenError();
  }

  const id = readString(payload, 'sub', 200);
  const name = readString(payload, 'name', 200);
  const role = payload.role;
  if (!isDocumentRole(role)) {
    throw new AccessTokenError();
  }

  let bucket: string;
  let prefix: string;
  try {
    bucket = validateBucketName(readScopeString(payload, 'bucket', 63));
    prefix = validateTokenPrefix(
      readScopeString(payload, 'prefix', 1024),
    );
  } catch {
    throw new AccessTokenError();
  }

  const documentId = readOptionalString(payload, 'doc', 200);
  if (documentId !== undefined && documentId === '') {
    throw new AccessTokenError();
  }

  // Service administration extends collection scope, never independent privacy
  // approval: an admin token must also be a service token and own its bucket.
  const service = readOptionalBoolean(payload, 'service');
  const admin = readOptionalBoolean(payload, 'admin');
  if (admin === true && service !== true) {
    throw new AccessTokenError();
  }
  if (admin === true && role !== 'owner') {
    throw new AccessTokenError();
  }

  const color = readOptionalString(payload, 'color', 50);
  const actor: Actor = {
    id,
    name,
    ...(color !== undefined ? {color} : {}),
  };

  let treeGrants: TreeGrant[] | undefined;
  let nodeRoles: Record<string, string[]> | undefined;
  try {
    assertNoLegacyTreeGrantAliases(payload);
    treeGrants = parseTreeGrants(payload.treeGrants);
    nodeRoles = parseNodeRoleGrants(payload.nodeRoles);
  } catch {
    // A malformed grant is an invalid token, never silently ignored: an
    // attacker could otherwise rely on partial parsing.
    throw new AccessTokenError();
  }

  return {
    actor,
    bucket,
    ...(documentId === undefined ? {} : {documentId}),
    expiresAt: payload.exp * 1000,
    prefix,
    role: role as DocumentRole,
    ...(service === true ? {service: true} : {}),
    ...(admin === true ? {admin: true} : {}),
    ...(treeGrants === undefined ? {} : {treeGrants}),
    ...(nodeRoles === undefined ? {} : {nodeRoles}),
  };
}

/**
 * Builds a verifier with fixed issuer/audience/key. The verifier only checks
 * the token; document binding and capabilities are enforced by `auth.ts` so a
 * token for document A never authorizes document B.
 */
export function createJwtVerifier(
  options: JwtVerifierOptions,
): AccessTokenVerifier {
  if (options.issuer.trim() === '' || options.audience.trim() === '') {
    throw new Error('JWT issuer and audience must be configured');
  }

  return async (token: string): Promise<AccessClaims> => {
    if (typeof token !== 'string' || token.trim() === '') {
      throw new AccessTokenError();
    }

    try {
      const {payload} = await jwtVerify(token, options.key, {
        algorithms: ['EdDSA'],
        audience: options.audience,
        clockTolerance: options.clockToleranceSeconds ?? 5,
        issuer: options.issuer,
      });
      return toAccessClaims(
        payload as Record<string, unknown>,
        options.clockToleranceSeconds ?? 5,
      );
    } catch (error) {
      if (error instanceof AccessTokenError) {
        throw error;
      }
      // Never include the token or low-level signature details in errors that
      // might be logged by a caller.
      throw new AccessTokenError();
    }
  };
}
