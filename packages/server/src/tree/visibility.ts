import {resolveExactTemplateNodeCapabilities} from '../templates/exact-acl.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';
import {getTreeAuthoringHint, type TreePolicyNode} from '../templates/tree-policy.js';
import {isReservedTreeOwner} from './claims.js';
import {
  expandCapabilities,
  TREE_CAPABILITIES,
  type NodeAcl,
  type ScopedTreeSnapshot,
  type ScopedVisibleTreeNode,
  type TreeCapability,
  type TreeCapabilityDto,
  type TreeClaims,
  type TreeNodeRow,
  type TreeSnapshot,
  type TreeWideTreeSnapshot,
  type VisibleTreeNode,
} from './types.js';

const ALL_CAPABILITIES = new Set<TreeCapability>(TREE_CAPABILITIES);

type CanonicalProjectionClaims = TreeClaims & {
  scope: 'tree-wide' | 'section';
  binding: NonNullable<TreeClaims['binding']>;
};

function canonicalClaims(claims: TreeClaims): CanonicalProjectionClaims | null {
  return claims.scope !== undefined && claims.binding !== undefined
    ? (claims as CanonicalProjectionClaims)
    : null;
}

function rolesForNode(claims: TreeClaims, nodeId: string): string[] {
  return [claims.role, ...(claims.nodeRoles?.[nodeId] ?? [])];
}

/**
 * Resolves legacy pre-cutover capabilities. Schema-3 resolution lives in
 * `resolveExactTemplateNodeCapabilities`; never add implication expansion there.
 */
export function resolveNodeCapabilities(input: {
  claims: TreeClaims;
  nodeId: string;
  nodeAcl: NodeAcl;
  parentCapabilities: ReadonlySet<TreeCapability>;
}): Set<TreeCapability> {
  if (input.claims.role === 'owner') {
    return new Set(ALL_CAPABILITIES);
  }

  const granted = new Set<TreeCapability>();
  for (const role of rolesForNode(input.claims, input.nodeId)) {
    for (const capability of input.nodeAcl[role] ?? []) {
      for (const expanded of expandCapabilities([capability])) {
        granted.add(expanded);
      }
    }
  }

  const effective = new Set<TreeCapability>();
  for (const capability of granted) {
    if (input.parentCapabilities.has(capability)) {
      effective.add(capability);
    }
  }
  return effective;
}

/**
 * Effective literal capabilities for one node from already-loaded rows,
 * including ancestor bounds. This is the single row-based walk used by both
 * review and authoring authority.
 */
export function resolveNodeCapabilitiesForRows(
  rows: readonly TreeNodeRow[],
  nodeId: string,
  claims: TreeClaims,
): Set<TreeCapability> {
  // The row walk resolves exact ACLs, which only need the canonical claims.
  // Legacy callers without scope/binding fall back to a non-reserved tree-wide
  // shape; canonical callers keep their exact binding.
  const canonical: CanonicalProjectionClaims =
    claims.scope !== undefined && claims.binding !== undefined
      ? (claims as CanonicalProjectionClaims)
      : {...claims, scope: 'tree-wide', binding: claims.binding ?? {}};
  if (isReservedTreeOwner(canonical)) {
    return new Set(ALL_CAPABILITIES);
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const path: TreeNodeRow[] = [];
  let current = byId.get(nodeId);
  const seen = new Set<string>();
  while (current !== undefined) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    path.unshift(current);
    current =
      current.parentId === null ? undefined : byId.get(current.parentId);
  }
  let parentCapabilities: ReadonlySet<TreeCapability> = ALL_CAPABILITIES;
  let capabilities: ReadonlySet<TreeCapability> = ALL_CAPABILITIES;
  for (let index = 0; index < path.length; index += 1) {
    const row = path[index]!;
    capabilities = resolveExactTemplateNodeCapabilities({
      claims: canonical,
      nodeId: row.id,
      nodeAcl: row.acl,
      parentCapabilities,
      ancestorPredicate: index < path.length - 1,
    });
    parentCapabilities = capabilities;
  }
  return new Set(capabilities);
}

function sortRows(rows: readonly TreeNodeRow[]): TreeNodeRow[] {
  return [...rows].sort((left, right) => {
    if (left.position !== right.position) {
      return left.position - right.position;
    }
    return left.id.localeCompare(right.id);
  });
}

function childMap(rows: readonly TreeNodeRow[]): Map<string | null, TreeNodeRow[]> {
  const children = new Map<string | null, TreeNodeRow[]>();
  for (const row of rows) {
    const siblings = children.get(row.parentId) ?? [];
    siblings.push(row);
    children.set(row.parentId, siblings);
  }
  for (const siblings of children.values()) {
    siblings.splice(0, siblings.length, ...sortRows(siblings));
  }
  return children;
}

function capabilityDto(capabilities: ReadonlySet<TreeCapability>): TreeCapabilityDto {
  return Object.fromEntries(
    TREE_CAPABILITIES.map((capability) => [capability, capabilities.has(capability)]),
  ) as TreeCapabilityDto;
}

function exactDescriptor(
  row: TreeNodeRow,
  capabilities: ReadonlySet<TreeCapability>,
  structure: {parentId: string | null; position: number},
): VisibleTreeNode;
function exactDescriptor(
  row: TreeNodeRow,
  capabilities: ReadonlySet<TreeCapability>,
  structure: null,
): ScopedVisibleTreeNode;
function exactDescriptor(
  row: TreeNodeRow,
  capabilities: ReadonlySet<TreeCapability>,
  structure: {parentId: string | null; position: number} | null,
): VisibleTreeNode | ScopedVisibleTreeNode {
  const descriptor: ScopedVisibleTreeNode = {
    id: row.id,
    kind: 'section',
    label: row.label,
    contentDocumentId: row.contentDocumentId,
    ...(row.content === null || row.content === undefined
      ? {}
      : {content: structuredClone(row.content)}),
    ...(row.placementKey === undefined ? {} : {placementKey: row.placementKey}),
    ...(row.sectionTypeKey === undefined ? {} : {sectionTypeKey: row.sectionTypeKey}),
    capabilities: capabilityDto(capabilities),
  };
  return structure === null ? descriptor : {...descriptor, ...structure};
}

function scopedResult(
  documentId: string,
  nodes: ScopedVisibleTreeNode[],
): ScopedTreeSnapshot {
  return {scope: 'section', documentId, rootId: null, nodes};
}

function filterLegacyTree(input: {
  documentId: string;
  treeVersion: number;
  rows: readonly TreeNodeRow[];
  claims: TreeClaims;
}): TreeWideTreeSnapshot {
  const children = childMap(input.rows);
  const nodes: VisibleTreeNode[] = [];
  let rootId: string | null = null;

  const visit = (
    parentId: string | null,
    parentCapabilities: ReadonlySet<TreeCapability>,
  ): void => {
    let visiblePosition = 0;
    for (const row of children.get(parentId) ?? []) {
      const capabilities = resolveNodeCapabilities({
        claims: input.claims,
        nodeId: row.id,
        nodeAcl: row.acl,
        parentCapabilities,
      });
      if (!capabilities.has('read')) continue;
      if (parentId === null && rootId === null) rootId = row.id;
      nodes.push({
        id: row.id,
        parentId,
        position: visiblePosition,
        kind: 'section',
        label: row.label,
        contentDocumentId: row.contentDocumentId,
      });
      visiblePosition += 1;
      visit(row.id, capabilities);
    }
  };

  visit(null, ALL_CAPABILITIES);
  return {
    documentId: input.documentId,
    treeVersion: input.treeVersion,
    rootId,
    nodes,
  };
}

function filterExactTreeWide(input: {
  documentId: string;
  treeVersion: number;
  rows: readonly TreeNodeRow[];
  claims: CanonicalProjectionClaims;
}): TreeWideTreeSnapshot {
  const children = childMap(input.rows);
  const nodes: VisibleTreeNode[] = [];
  let rootId: string | null = null;

  const visit = (
    parentId: string | null,
    parentCapabilities: ReadonlySet<TreeCapability>,
  ): void => {
    let visiblePosition = 0;
    for (const row of children.get(parentId) ?? []) {
      const capabilities = resolveExactTemplateNodeCapabilities({
        claims: input.claims,
        nodeId: row.id,
        nodeAcl: row.acl,
        parentCapabilities,
      });
      if (!capabilities.has('read')) {
        // Hidden descendants and their descriptors are never visited.
        continue;
      }
      if (parentId === null && rootId === null) rootId = row.id;
      nodes.push(exactDescriptor(row, capabilities, {
        parentId,
        position: visiblePosition,
      }));
      visiblePosition += 1;
      visit(row.id, capabilities);
    }
  };

  visit(null, ALL_CAPABILITIES);
  return {
    documentId: input.documentId,
    treeVersion: input.treeVersion,
    rootId,
    nodes,
  };
}

function filterExactScoped(input: {
  documentId: string;
  rows: readonly TreeNodeRow[];
  claims: CanonicalProjectionClaims;
}): ScopedTreeSnapshot {
  const binding = input.claims.binding;
  if (binding.nodeId === undefined || binding.documentId === undefined) {
    return scopedResult(input.documentId, []);
  }
  const target = input.rows.find(
    (row) =>
      row.documentId === input.documentId &&
      row.id === binding.nodeId &&
      row.contentDocumentId === binding.documentId,
  );
  if (target === undefined) return scopedResult(input.documentId, []);

  const byId = new Map(input.rows.map((row) => [row.id, row]));
  const ancestors: TreeNodeRow[] = [];
  const seen = new Set([target.id]);
  let parentId = target.parentId;
  while (parentId !== null) {
    if (seen.has(parentId)) return scopedResult(input.documentId, []);
    seen.add(parentId);
    const ancestor = byId.get(parentId);
    if (ancestor === undefined || ancestor.documentId !== input.documentId) {
      return scopedResult(input.documentId, []);
    }
    ancestors.push(ancestor);
    parentId = ancestor.parentId;
  }
  ancestors.reverse();

  // Ancestors are base-role predicates only. Their caps bound the target but
  // they are neither emitted nor treated as scoped grants themselves.
  let parentCapabilities: ReadonlySet<TreeCapability> = ALL_CAPABILITIES;
  for (const ancestor of ancestors) {
    const capabilities = resolveExactTemplateNodeCapabilities({
      claims: input.claims,
      nodeId: ancestor.id,
      nodeAcl: ancestor.acl,
      parentCapabilities,
      ancestorPredicate: true,
    });
    if (!capabilities.has('read')) return scopedResult(input.documentId, []);
    parentCapabilities = capabilities;
  }

  const capabilities = resolveExactTemplateNodeCapabilities({
    claims: input.claims,
    nodeId: target.id,
    nodeAcl: target.acl,
    parentCapabilities,
  });
  if (!capabilities.has('read')) return scopedResult(input.documentId, []);
  return scopedResult(input.documentId, [exactDescriptor(target, capabilities, null)]);
}

/**
 * Projects rows under an explicitly selected ACL mode. Legacy implication and
 * exact schema-1 behavior are never inferred from a request or snapshot schema.
 */
export function filterTree(input: {
  documentId: string;
  treeVersion: number;
  rows: readonly TreeNodeRow[];
  claims: TreeClaims;
  capabilityMode: 'legacy-implied' | 'template-exact';
}): TreeSnapshot {
  if (input.capabilityMode === 'legacy-implied') return filterLegacyTree(input);
  const claims = canonicalClaims(input.claims);
  if (claims === null) {
    return input.claims.scope === 'section'
      ? scopedResult(input.documentId, [])
      : {documentId: input.documentId, treeVersion: input.treeVersion, rootId: null, nodes: []};
  }
  return claims.scope === 'section'
    ? filterExactScoped({...input, claims})
    : filterExactTreeWide({...input, claims});
}

/**
 * Adds owner-only hints after visibility filtering. Every hint is resolved
 * against the complete current graph, while only already-visible rows receive
 * a descriptor; scoped/non-owner callers never enter this projection.
 */
export function projectOwnerAuthoringHints(input: {
  snapshot: TreeWideTreeSnapshot;
  rows: readonly TreeNodeRow[];
  manifest: TreeTemplateManifest;
}): TreeWideTreeSnapshot {
  const graph: TreePolicyNode[] = input.rows.map((row) => {
    if (
      row.content === null || row.content === undefined ||
      row.sectionTypeKey === null || row.sectionTypeKey === undefined
    ) {
      throw new Error(`Pinned tree node ${row.id} has incomplete provenance`);
    }
    return {
      id: row.id,
      parentId: row.parentId,
      position: row.position,
      placementKey: row.placementKey ?? null,
      sectionTypeKey: row.sectionTypeKey,
      content: row.content,
    };
  });
  return {
    ...input.snapshot,
    nodes: input.snapshot.nodes.map((node) => ({
      ...node,
      authoring: getTreeAuthoringHint(input.manifest, graph, node.id),
    })),
  };
}

/** IDs the caller can see in a snapshot, for SSE event filtering. */
export function visibleNodeIds(snapshot: TreeSnapshot): Set<string> {
  return new Set(snapshot.nodes.map((node) => node.id));
}
