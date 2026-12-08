import {generateKeyPair, SignJWT} from 'jose';

import {
  isDocumentRole,
  parseTemplateRoleGrants,
  type Actor,
  type DocumentRole,
  type TemplateRoleGrants,
  type TreeGrant,
} from './auth-types.js';
import {env} from './env.js';
import {
  parseNodeRoleGrants,
  parseTreeGrants,
  TREE_GRANT_LIMITS,
} from './tree/claims.js';

const DEV_TOKEN_TTL_SECONDS = TREE_GRANT_LIMITS.maxTokenSeconds;

const DEV_COLORS = [
  '#2563eb',
  '#7c3aed',
  '#db2777',
  '#ea580c',
  '#16a34a',
  '#0891b2',
] as const;

export const DEV_ACTOR: Actor = {
  id: 'dev-user',
  name: 'Dev User',
  color: '#64748b',
};

function devColor(name: string): string {
  let hash = 0;
  for (const character of name) {
    hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  }
  return DEV_COLORS[hash % DEV_COLORS.length] ?? DEV_ACTOR.color!;
}

let keyPairPromise: Promise<CryptoKeyPair> | null = null;

/**
 * In-memory Ed25519 keypair for local development. It is intentionally never
 * persisted: restarting the server invalidates all dev tokens.
 */
export function getDevKeyPair(): Promise<CryptoKeyPair> {
  keyPairPromise ??= generateKeyPair('EdDSA', {
    crv: 'Ed25519',
    extractable: true,
  });
  return keyPairPromise;
}

export type DevTokenInput = {
  bucket: string;
  prefix?: string;
  /** Optional `doc` claim; when present the token is narrowed to this id. */
  documentId?: string;
  role: DocumentRole;
  name?: string;
  /** Optional host-signed named-role assignments for section grants. */
  templateRoles?: TemplateRoleGrants;
  treeGrants?: unknown;
  nodeRoles?: unknown;
};

/**
 * Signs a real bucket/prefix-scoped JWT so the sandbox exercises the same
 * verification path as production. Only call this when AUTH_MODE=dev.
 */
export async function signDevToken(input: DevTokenInput): Promise<string> {
  if (!isDocumentRole(input.role)) {
    throw new Error('Invalid document role');
  }
  const prefix = input.prefix ?? '';

  let templateRoles: TemplateRoleGrants | undefined;
  try {
    templateRoles = parseTemplateRoleGrants(input.templateRoles);
  } catch {
    // The route validates first and returns 400; this guard keeps direct
    // callers from ever signing a token that verification would reject.
    throw new Error('Invalid template roles');
  }

  let treeGrants: TreeGrant[] | undefined;
  try {
    treeGrants = parseTreeGrants(input.treeGrants);
  } catch {
    throw new Error('Invalid tree grants');
  }
  let nodeRoles: Record<string, string[]> | undefined;
  try {
    nodeRoles = parseNodeRoleGrants(input.nodeRoles);
  } catch {
    throw new Error('Invalid node roles');
  }

  const rawName =
    typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
  const actor: Actor =
    rawName === ''
      ? DEV_ACTOR
      : {
          id: `dev:${rawName}`,
          name: rawName,
          color: devColor(rawName),
        };

  const {privateKey} = await getDevKeyPair();
  const now = Math.floor(Date.now() / 1000);

  return new SignJWT({
    bucket: input.bucket,
    color: actor.color,
    ...(input.documentId === undefined ? {} : {doc: input.documentId}),
    name: actor.name,
    prefix,
    role: input.role,
    ...(templateRoles === undefined ? {} : {templateRoles}),
    ...(treeGrants === undefined ? {} : {treeGrants}),
    ...(nodeRoles === undefined ? {} : {nodeRoles}),
  })
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject(actor.id)
    .setIssuer(env.AUTH_ISSUER)
    .setAudience(env.AUTH_AUDIENCE)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + DEV_TOKEN_TTL_SECONDS)
    .sign(privateKey);
}
