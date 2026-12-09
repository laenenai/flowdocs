import type {KeyObject} from 'node:crypto';
import {SignJWT} from 'jose';

import {
  isDocumentRole,
  parseTemplateRoleGrants,
  type Actor,
  type DocumentRole,
  type TemplateRoleGrants,
  type TreeGrant,
} from './auth-types.js';
import {validateBucketName, validateTokenPrefix} from './scope.js';
import {
  parseNodeRoleGrants,
  parseTreeGrants,
  TREE_GRANT_LIMITS,
} from './tree/claims.js';

const DEFAULT_TTL_SECONDS = 300;

export type SignAccessTokenInput = {
  actor: Actor;
  bucket: string;
  prefix?: string;
  role: DocumentRole;
  documentId?: string;
  templateRoles?: unknown;
  treeGrants?: unknown;
  nodeRoles?: unknown;
  service?: boolean;
  admin?: boolean;
  issuer: string;
  audience: string;
  ttlSeconds?: number;
  nowSeconds?: number;
};

/**
 * An admin token must also be a service token that owns the bucket it acts on.
 * Verification enforces the same rule independently; signing fails early so a
 * CLI or harness can never create a half-privileged token.
 */
export function assertServiceAdminRules(
  input: Pick<SignAccessTokenInput, 'role' | 'service' | 'admin'>,
): void {
  if (input.admin === true && input.service !== true) {
    throw new Error('admin requires service');
  }
  if (input.admin === true && input.role !== 'owner') {
    throw new Error('admin tokens must be owner tokens');
  }
}

/**
 * Builds the claim set shared by the CLI, scripts, and tests. This module must
 * not import `env.ts` so callers can sign with an explicit issuer, audience,
 * and key.
 */
export function accessTokenClaims(
  input: SignAccessTokenInput,
): Record<string, unknown> {
  if (!isDocumentRole(input.role)) {
    throw new Error('Invalid document role');
  }

  const bucket = validateBucketName(input.bucket);
  const prefix = validateTokenPrefix(input.prefix ?? '');

  const templateRoles: TemplateRoleGrants | undefined =
    parseTemplateRoleGrants(input.templateRoles);
  const treeGrants: TreeGrant[] | undefined = parseTreeGrants(input.treeGrants);
  const nodeRoles: Record<string, string[]> | undefined =
    parseNodeRoleGrants(input.nodeRoles);

  assertServiceAdminRules(input);

  const ttlSeconds = input.ttlSeconds ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new Error('Token TTL must be between 1 and 900 seconds');
  }
  if (ttlSeconds > TREE_GRANT_LIMITS.maxTokenSeconds) {
    throw new Error(
      `Token TTL must not exceed ${TREE_GRANT_LIMITS.maxTokenSeconds} seconds`,
    );
  }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);

  return {
    iss: input.issuer,
    aud: input.audience,
    sub: input.actor.id,
    name: input.actor.name,
    bucket,
    prefix,
    role: input.role,
    iat: now,
    nbf: now,
    exp: now + ttlSeconds,
    ...(input.documentId === undefined ? {} : {doc: input.documentId}),
    ...(input.actor.color === undefined ? {} : {color: input.actor.color}),
    ...(templateRoles === undefined ? {} : {templateRoles}),
    ...(treeGrants === undefined ? {} : {treeGrants}),
    ...(nodeRoles === undefined ? {} : {nodeRoles}),
    ...(input.service === true ? {service: true} : {}),
    ...(input.admin === true ? {admin: true} : {}),
  };
}

export async function signAccessToken(
  input: SignAccessTokenInput,
  privateKey: CryptoKey | KeyObject,
): Promise<string> {
  return new SignJWT(accessTokenClaims(input))
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .sign(privateKey);
}
