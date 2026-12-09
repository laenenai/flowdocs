import {
  isDocumentRole,
  type AccessClaims,
  type DocumentRole,
  type TreeGrant,
} from '../auth-types.js';
import {scopeContains, validateBucketName, validateTokenPrefix} from '../scope.js';
import type {TreeGrantBinding} from './types.js';

export type {TreeGrant} from '../auth-types.js';
export type {TreeGrantBinding} from './types.js';

export type TreeResource = {
  treeId: string;
  bucket: string;
  key: string;
  nodeId?: string;
  documentId?: string;
};

export type TreeClaims = {
  role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
  scope: 'tree-wide' | 'section';
  /** Section claims carry the resolved current attachment, not request input. */
  binding: TreeGrantBinding;
};

export const TREE_GRANT_LIMITS = {
  grants: 8,
  grantsBytes: 65_536,
  nodes: 64,
  rolesPerNode: 32,
  nodeIdLength: 200,
  nodeRolesBytes: 16_384,
  maxTokenSeconds: 900,
} as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLE_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f-\u009f]/;
const LEGACY_TREE_GRANT_ALIASES = [
  'treeGrant',
  'scope',
  'treeRole',
  'contentDocumentIds',
] as const;
const TREE_GRANT_FIELDS = new Set([
  'treeId',
  'bucket',
  'prefix',
  'role',
  'nodeRoles',
  'nodeId',
  'documentId',
]);

export class TreeGrantClaimError extends Error {
  constructor(message = 'Invalid tree grant claims') {
    super(message);
    this.name = 'TreeGrantClaimError';
  }
}

function invalid(message: string): never {
  throw new TreeGrantClaimError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonBytes(value: unknown, field: string): number {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) {
      invalid(`${field} must be JSON serializable`);
    }
    return Buffer.byteLength(json, 'utf8');
  } catch (error) {
    if (error instanceof TreeGrantClaimError) {
      throw error;
    }
    return invalid(`${field} must be JSON serializable`);
  }
}

function own(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function readBinding(
  record: Record<string, unknown>,
  field: 'nodeId' | 'documentId',
): string | undefined {
  if (!own(record, field)) {
    return undefined;
  }
  const value = record[field];
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > TREE_GRANT_LIMITS.nodeIdLength ||
    CONTROL_CHARACTER_RE.test(value)
  ) {
    return invalid(`Invalid ${field} in treeGrants`);
  }
  return value;
}

export function assertNoLegacyTreeGrantAliases(value: unknown): void {
  if (!isRecord(value)) {
    return;
  }
  if (LEGACY_TREE_GRANT_ALIASES.some((alias) => own(value, alias))) {
    invalid('Legacy scoped-tree grant aliases are not supported');
  }
}

export function parseNodeRoleGrants(
  value: unknown,
): Record<string, string[]> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    invalid('nodeRoles must be an object');
  }
  if (jsonBytes(value, 'nodeRoles') > TREE_GRANT_LIMITS.nodeRolesBytes) {
    invalid('nodeRoles exceeds 16 KiB');
  }

  const entries = Object.entries(value);
  if (entries.length > TREE_GRANT_LIMITS.nodes) {
    invalid('Too many node role assignments');
  }

  const parsed: Array<[string, string[]]> = [];
  for (const [nodeId, rawRoles] of entries) {
    if (
      nodeId.length === 0 ||
      nodeId.length > TREE_GRANT_LIMITS.nodeIdLength ||
      CONTROL_CHARACTER_RE.test(nodeId)
    ) {
      invalid('Invalid node id in nodeRoles');
    }
    if (!Array.isArray(rawRoles) || rawRoles.length > TREE_GRANT_LIMITS.rolesPerNode) {
      invalid('Invalid role array in nodeRoles');
    }

    const roles = new Set<string>();
    for (const role of rawRoles) {
      if (
        typeof role !== 'string' ||
        !ROLE_KEY_RE.test(role) ||
        role === 'owner' ||
        roles.has(role)
      ) {
        invalid('Invalid or reserved role in nodeRoles');
      }
      roles.add(role);
    }
    parsed.push([nodeId, [...roles]]);
  }

  // fromEntries creates own data properties, including for `__proto__` ids.
  const result = Object.fromEntries(parsed) as Record<string, string[]>;
  if (jsonBytes(result, 'nodeRoles') > TREE_GRANT_LIMITS.nodeRolesBytes) {
    invalid('nodeRoles exceeds 16 KiB');
  }
  return result;
}

type TreeScopeState = {
  treeWide: boolean;
  sections: boolean;
  nodeIds: Set<string>;
  documentIds: Set<string>;
};

export function parseTreeGrants(value: unknown): TreeGrant[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > TREE_GRANT_LIMITS.grants) {
    invalid('treeGrants must be an array of at most 8 grants');
  }
  if (jsonBytes(value, 'treeGrants') > TREE_GRANT_LIMITS.grantsBytes) {
    invalid('treeGrants exceeds 64 KiB');
  }

  const grants: TreeGrant[] = [];
  const trees = new Map<string, TreeScopeState>();

  for (const rawGrant of value) {
    if (!isRecord(rawGrant)) {
      invalid('Each tree grant must be an object');
    }
    if (Object.keys(rawGrant).some((key) => !TREE_GRANT_FIELDS.has(key))) {
      invalid('Unknown field in treeGrants');
    }
    for (const field of ['treeId', 'bucket', 'prefix', 'role'] as const) {
      if (!own(rawGrant, field)) {
        invalid(`Missing ${field} in treeGrants`);
      }
    }

    const treeId = rawGrant.treeId;
    const role = rawGrant.role;
    if (typeof treeId !== 'string' || !UUID_RE.test(treeId)) {
      invalid('treeId must be a UUID');
    }
    if (!isDocumentRole(role)) {
      invalid('Invalid base role in treeGrants');
    }

    let bucket: string;
    let prefix: string;
    try {
      bucket = validateBucketName(rawGrant.bucket);
      prefix = validateTokenPrefix(rawGrant.prefix);
    } catch {
      return invalid('Invalid bucket or prefix in treeGrants');
    }

    const nodeId = readBinding(rawGrant, 'nodeId');
    const documentId = readBinding(rawGrant, 'documentId');
    if (own(rawGrant, 'nodeRoles') && rawGrant.nodeRoles === undefined) {
      invalid('nodeRoles must be omitted or an object');
    }
    const nodeRoles = own(rawGrant, 'nodeRoles')
      ? parseNodeRoleGrants(rawGrant.nodeRoles)
      : undefined;
    const scoped = nodeId !== undefined || documentId !== undefined;
    if (scoped && role === 'owner') {
      invalid('Reserved tree owner requires an unbound tree-wide grant');
    }
    if (
      scoped &&
      nodeRoles !== undefined &&
      (nodeId === undefined
        ? false
        : Object.keys(nodeRoles).some((roleNodeId) => roleNodeId !== nodeId))
    ) {
      invalid('Scoped nodeRoles must name only the bound node');
    }

    const state = trees.get(treeId) ?? {
      treeWide: false,
      sections: false,
      nodeIds: new Set<string>(),
      documentIds: new Set<string>(),
    };
    if (scoped) {
      if (state.treeWide) {
        invalid('Tree-wide and section grants cannot be mixed');
      }
      if (
        (nodeId !== undefined && state.nodeIds.has(nodeId)) ||
        (documentId !== undefined && state.documentIds.has(documentId))
      ) {
        invalid('Duplicate section binding in treeGrants');
      }
      state.sections = true;
      if (nodeId !== undefined) {
        state.nodeIds.add(nodeId);
      }
      if (documentId !== undefined) {
        state.documentIds.add(documentId);
      }
    } else {
      if (state.treeWide || state.sections) {
        invalid('A tree permits only one tree-wide grant');
      }
      state.treeWide = true;
    }
    trees.set(treeId, state);

    grants.push({
      treeId,
      bucket,
      prefix,
      role,
      ...(nodeRoles === undefined ? {} : {nodeRoles}),
      ...(nodeId === undefined ? {} : {nodeId}),
      ...(documentId === undefined ? {} : {documentId}),
    });
  }

  if (jsonBytes(grants, 'treeGrants') > TREE_GRANT_LIMITS.grantsBytes) {
    invalid('treeGrants exceeds 64 KiB');
  }
  return grants;
}

function resourceContains(grant: TreeGrant, resource: TreeResource): boolean {
  return (
    grant.treeId === resource.treeId &&
    scopeContains(grant, {bucket: resource.bucket, key: resource.key})
  );
}

export function toTreeClaims(
  claims: AccessClaims,
  resource: TreeResource,
): TreeClaims | null {
  if (claims.wildcard === true) {
    // Dev-only wildcard claims are constructed internally after access checks;
    // JWT verification can never create this marker.
    return {role: 'owner', scope: 'tree-wide', binding: {}};
  }

  if (
    claims.documentId !== undefined &&
    resource.documentId !== undefined &&
    claims.documentId !== resource.documentId
  ) {
    return null;
  }

  let grants: TreeGrant[] | undefined;
  try {
    grants = parseTreeGrants(claims.treeGrants);
  } catch {
    return null;
  }
  if (grants === undefined) {
    return null;
  }

  const candidates = grants.filter((grant) => resourceContains(grant, resource));
  const treeWide = candidates.filter(
    (grant) => grant.nodeId === undefined && grant.documentId === undefined,
  );
  if (treeWide.length === 1) {
    const selected = treeWide[0]!;
    return {
      role: selected.role,
      ...(selected.nodeRoles === undefined ? {} : {nodeRoles: selected.nodeRoles}),
      scope: 'tree-wide',
      binding: {},
    };
  }
  if (treeWide.length !== 0 || resource.nodeId === undefined || resource.documentId === undefined) {
    return null;
  }

  const sections = candidates.filter(
    (grant) =>
      (grant.nodeId !== undefined || grant.documentId !== undefined) &&
      (claims.documentId === undefined || claims.documentId === resource.documentId) &&
      (grant.nodeId === undefined || grant.nodeId === resource.nodeId) &&
      (grant.documentId === undefined || grant.documentId === resource.documentId),
  );
  // In particular, twin node-only/document-only entries conflict here, after
  // both resolve to the one current attachment; there is no first-match rule.
  if (sections.length !== 1) {
    return null;
  }

  const selected = sections[0]!;
  if (
    selected.nodeRoles !== undefined &&
    Object.keys(selected.nodeRoles).some((nodeId) => nodeId !== resource.nodeId)
  ) {
    return null;
  }
  return {
    role: selected.role,
    ...(selected.nodeRoles === undefined ? {} : {nodeRoles: selected.nodeRoles}),
    scope: 'section',
    binding: {nodeId: resource.nodeId, documentId: resource.documentId},
  };
}

/**
 * Admission-only check: does this token carry exactly one usable canonical
 * grant for the tree address? Unlike `toTreeClaims` it does not need a node
 * binding, so a section grant recognizes a pinned tree without granting
 * tree-wide authority. Ambiguous tree-wide duplicates still fail closed.
 */
export function hasCanonicalTreeGrant(
  claims: AccessClaims,
  resource: Pick<TreeResource, 'treeId' | 'bucket' | 'key'>,
): boolean {
  if (claims.wildcard === true) return true;
  let grants: TreeGrant[] | undefined;
  try {
    grants = parseTreeGrants(claims.treeGrants);
  } catch {
    return false;
  }
  if (grants === undefined) return false;
  const candidates = grants.filter((grant) =>
    resourceContains(grant, resource as TreeResource),
  );
  const treeWide = candidates.filter(
    (grant) => grant.nodeId === undefined && grant.documentId === undefined,
  );
  if (treeWide.length === 1) return true;
  if (treeWide.length > 1) return false;
  return candidates.some(
    (grant) => grant.nodeId !== undefined || grant.documentId !== undefined,
  );
}

export function isReservedTreeOwner(claims: TreeClaims): boolean {
  return (
    claims.role === 'owner' &&
    claims.scope === 'tree-wide' &&
    claims.binding.nodeId === undefined &&
    claims.binding.documentId === undefined
  );
}
