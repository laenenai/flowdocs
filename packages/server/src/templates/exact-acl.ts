import {isReservedTreeOwner, type TreeClaims} from '../tree/claims.js';
import {
  TREE_CAPABILITIES,
  type NodeAcl,
  type TreeCapability,
} from '../tree/types.js';
import type {
  TreePlacement,
  TreeTemplateManifest,
} from './tree-manifest.js';

const ALL_CAPABILITIES = new Set<TreeCapability>(TREE_CAPABILITIES);
const CANONICAL_CAPABILITIES: ReadonlySet<string> = new Set(TREE_CAPABILITIES);

function cloneAcl(acl: NodeAcl): NodeAcl {
  if (acl === null || typeof acl !== 'object' || Array.isArray(acl)) {
    throw new Error('Exact node ACL must be a complete role map');
  }
  return Object.fromEntries(
    Object.entries(acl).map(([role, capabilities]) => {
      if (!Array.isArray(capabilities)) {
        throw new Error(`Exact node ACL role ${role} must contain a capability array`);
      }
      return [role, [...capabilities]];
    }),
  );
}

function defaultAcl(manifest: TreeTemplateManifest): NodeAcl {
  return Object.fromEntries(
    Object.entries(manifest.acl).map(([role, value]) => [
      role,
      [...value.capabilities],
    ]),
  );
}

function findPlacement(
  root: TreePlacement,
  placementKey: string,
): TreePlacement {
  const pending = [root];
  while (pending.length > 0) {
    const placement = pending.shift()!;
    if (placement.key === placementKey) return placement;
    pending.push(...placement.children);
  }
  throw new Error(`Unknown exact template placement ${placementKey}`);
}

/**
 * Selects one complete ACL map from the current standalone manifest. Overrides
 * are replacements, never role- or capability-level deltas.
 */
export function selectExactNodeAcl(
  manifest: TreeTemplateManifest,
  node: {sectionTypeKey: string; placementKey: string | null},
): NodeAcl {
  if (!Object.hasOwn(manifest.sectionTypes, node.sectionTypeKey)) {
    throw new Error(`Unknown exact template section type ${node.sectionTypeKey}`);
  }
  const sectionType = manifest.sectionTypes[node.sectionTypeKey]!;
  let placement: TreePlacement | undefined;
  if (node.placementKey !== null) {
    placement = findPlacement(manifest.tree.root, node.placementKey);
    if (placement.type !== node.sectionTypeKey) {
      throw new Error(
        `Exact placement ${node.placementKey} does not use section type ${node.sectionTypeKey}`,
      );
    }
    if (Object.hasOwn(placement, 'acl') && placement.acl !== undefined) {
      return cloneAcl(placement.acl);
    }
  }
  if (Object.hasOwn(sectionType, 'acl') && sectionType.acl !== undefined) {
    return cloneAcl(sectionType.acl);
  }
  return defaultAcl(manifest);
}

function literalCapabilities(nodeAcl: NodeAcl, role: string): TreeCapability[] {
  if (!Object.hasOwn(nodeAcl, role)) return [];
  const capabilities = nodeAcl[role];
  if (!Array.isArray(capabilities)) return [];
  return capabilities.filter(
    (capability): capability is TreeCapability =>
      typeof capability === 'string' && CANONICAL_CAPABILITIES.has(capability),
  );
}

/**
 * Resolves literal schema-3 grants. There is deliberately no implication
 * expansion and no owner role-map fallback for scoped or nested `owner` names.
 */
export function resolveExactTemplateNodeCapabilities(input: {
  claims: TreeClaims;
  nodeId: string;
  nodeAcl: NodeAcl;
  parentCapabilities: ReadonlySet<TreeCapability>;
  /** Evaluate the signed base role only; never admit bound-node authority. */
  ancestorPredicate?: boolean;
}): Set<TreeCapability> {
  if (isReservedTreeOwner(input.claims)) {
    return new Set(ALL_CAPABILITIES);
  }

  const roles: string[] = [];
  if (input.claims.role !== 'owner') roles.push(input.claims.role);
  if (input.ancestorPredicate !== true && Object.hasOwn(input.claims.nodeRoles ?? {}, input.nodeId)) {
    for (const role of input.claims.nodeRoles?.[input.nodeId] ?? []) {
      if (role !== 'owner' && role !== input.claims.role && !roles.includes(role)) {
        roles.push(role);
      }
    }
  }

  const granted = new Set<TreeCapability>();
  for (const role of roles) {
    for (const capability of literalCapabilities(input.nodeAcl, role)) {
      // Publication rejects this for non-owners; corrupt persisted data still
      // cannot manufacture structural authority at runtime.
      if (capability !== 'manage_tree') granted.add(capability);
    }
  }

  const effective = new Set<TreeCapability>();
  for (const capability of granted) {
    if (input.parentCapabilities.has(capability)) effective.add(capability);
  }
  return effective;
}
