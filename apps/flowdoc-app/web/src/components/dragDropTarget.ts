import type { TreeNode } from '../api/trees';

export type DropKind = 'before' | 'after' | 'nest';
export type MoveDestination = { parentId: string; position: number };

export function isDraggableNode(node: TreeNode): boolean {
  return node.parentId !== null &&
    (node.authoring?.actions.reorder === true || node.authoring?.actions.reparent === true);
}

function childrenOf(nodes: readonly TreeNode[], parentId: string): TreeNode[] {
  return nodes
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => (left.position - right.position) || left.id.localeCompare(right.id));
}

function isSelfOrDescendant(
  nodes: readonly TreeNode[], ancestorId: string, candidateId: string,
): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  let cursor = byId.get(candidateId);
  while (cursor !== undefined && cursor.parentId !== null) {
    if (cursor.parentId === ancestorId) return true;
    if (seen.has(cursor.id)) return false;
    seen.add(cursor.id);
    cursor = byId.get(cursor.parentId);
  }
  return false;
}

/**
 * Resolve a drop into the move API's `{parentId, position}`. `position` is the
 * index in the destination sibling list after the dragged node is removed, the
 * same normalization `planTreeMutation` applies on the server.
 */
export function computeDropDestination(input: {
  nodes: readonly TreeNode[];
  rootId: string;
  draggedId: string;
  targetId: string;
  kind: DropKind;
}): MoveDestination | null {
  const byId = new Map(input.nodes.map((node) => [node.id, node]));
  const dragged = byId.get(input.draggedId);
  const target = byId.get(input.targetId);
  if (dragged === undefined || target === undefined || !isDraggableNode(dragged)) return null;
  if (input.kind !== 'nest' && target.parentId === null) return null;
  if (dragged.id === target.id || isSelfOrDescendant(input.nodes, dragged.id, target.id)) return null;

  const parentId = input.kind === 'nest' ? target.id : target.parentId!;
  const sameParent = dragged.parentId === parentId;
  const allowed = sameParent
    ? dragged.authoring?.actions.reorder === true
    : dragged.authoring?.actions.reparent === true;
  if (!allowed) return null;

  const siblings = childrenOf(input.nodes, parentId).filter((node) => node.id !== dragged.id);
  if (input.kind === 'nest') return { parentId, position: siblings.length };
  const index = siblings.findIndex((node) => node.id === target.id);
  if (index < 0) return null;
  return { parentId, position: input.kind === 'before' ? index : index + 1 };
}
