import type { TreeNode } from '../api/trees';

export type OrderedNode = {
  node: TreeNode;
  depth: number;
  childCount: number;
};

/**
 * Root-first pre-order over exactly the nodes the server returned. Nodes whose
 * parent is absent stay at the top level; nothing is synthesized or reordered
 * beyond each parent's `position`.
 */
export function orderTreeNodes(nodes: TreeNode[], rootId: string): OrderedNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, TreeNode[]>();
  const flat: TreeNode[] = [];
  for (const node of nodes) {
    if (node.parentId === null || node.parentId === undefined || !byId.has(node.parentId)) {
      flat.push(node);
      continue;
    }
    const list = children.get(node.parentId) ?? [];
    list.push(node);
    children.set(node.parentId, list);
  }
  for (const list of children.values()) {
    list.sort((left, right) => (left.position ?? 0) - (right.position ?? 0));
  }

  const ordered: OrderedNode[] = [];
  const seen = new Set<string>();
  const visit = (node: TreeNode, depth: number): void => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    ordered.push({
      node,
      depth,
      childCount: (children.get(node.id) ?? []).length,
    });
    for (const child of children.get(node.id) ?? []) visit(child, depth + 1);
  };

  const root = byId.get(rootId);
  if (root !== undefined) visit(root, 0);
  for (const node of flat) visit(node, 0);
  for (const node of nodes) visit(node, 0);
  return ordered;
}
