import {
  expandCapabilities,
  TREE_CAPABILITIES,
  type NodeAcl,
  type TreeCapability,
  type TreeClaims,
  type TreeNodeRow,
  type TreeSnapshot,
  type VisibleTreeNode,
} from './types.js';

const ALL_CAPABILITIES = new Set<TreeCapability>(TREE_CAPABILITIES);

function rolesForNode(claims: TreeClaims, nodeId: string): string[] {
  return [claims.role, ...(claims.nodeRoles?.[nodeId] ?? [])];
}

/**
 * Resolves the effective capabilities on one node.
 *
 * The parent capability set is an upper bound: a child can restrict further,
 * but it can never grant a capability the parent did not grant. The owner
 * bypass is deliberate: an owner who cannot see a node cannot administer it.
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

function sortRows(rows: readonly TreeNodeRow[]): TreeNodeRow[] {
  return [...rows].sort((left, right) => {
    if (left.position !== right.position) {
      return left.position - right.position;
    }
    return left.id.localeCompare(right.id);
  });
}

/**
 * Projects the full tree into the caller's visible tree.
 *
 * Hidden nodes are removed with their whole subtree. Visible sibling
 * positions are reindexed from zero, so a removed node leaves no gap and no
 * position-based hint. The returned snapshot contains only visible IDs,
 * labels, and content-document pointers.
 */
export function filterTree(input: {
  documentId: string;
  treeVersion: number;
  rows: readonly TreeNodeRow[];
  claims: TreeClaims;
}): TreeSnapshot {
  const children = new Map<string | null, TreeNodeRow[]>();
  for (const row of input.rows) {
    const siblings = children.get(row.parentId) ?? [];
    siblings.push(row);
    children.set(row.parentId, siblings);
  }
  for (const siblings of children.values()) {
    siblings.splice(0, siblings.length, ...sortRows(siblings));
  }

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
      if (!capabilities.has('read')) {
        // A hidden node is a whole hidden subtree. Do not visit its children:
        // a child can never be visible under an invisible parent.
        continue;
      }

      if (parentId === null && rootId === null) {
        rootId = row.id;
      }
      nodes.push({
        id: row.id,
        parentId,
        position: visiblePosition,
        kind: row.kind,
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

/** IDs the caller can see in a snapshot, for SSE event filtering. */
export function visibleNodeIds(snapshot: TreeSnapshot): Set<string> {
  return new Set(snapshot.nodes.map((node) => node.id));
}
