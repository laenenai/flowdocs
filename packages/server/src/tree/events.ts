import type {TreeEvent, TreeSnapshot} from './types.js';

export function treeChanged(
  treeVersion: number,
  at: string = new Date().toISOString(),
): TreeEvent {
  return {type: 'tree.changed', treeVersion, at};
}

/**
 * Reduces an event to what the caller may see.
 *
 * A node-specific event is forwarded only when the caller already knows the
 * node. Any event that names an invisible node becomes a generic
 * `tree.changed`, which tells the client to refetch a filtered snapshot
 * without disclosing a hidden id, label, or position.
 */
export function filterTreeEvent(
  event: TreeEvent,
  visibleNodeIds: ReadonlySet<string>,
): TreeEvent {
  if (event.type === 'tree.changed') {
    return event;
  }
  if (event.nodeId === undefined) {
    return event;
  }
  if (visibleNodeIds.has(event.nodeId)) {
    return event;
  }
  return treeChanged(event.treeVersion, event.at);
}

/**
 * Projects a node-specific event into the caller's filtered coordinates.
 *
 * The event log stores raw sibling positions and parent IDs. A caller who
 * cannot see some of those siblings or the raw parent must never receive them,
 * so every structural field is replaced from the caller's current snapshot.
 * A node outside the snapshot becomes a generic `tree.changed`.
 */
export function projectTreeEvent(
  event: TreeEvent,
  snapshot: TreeSnapshot | null,
): TreeEvent {
  if (event.type === 'tree.changed') {
    return event;
  }
  if (event.nodeId === undefined) {
    return event;
  }
  if (snapshot?.scope === 'section') {
    const node = snapshot.nodes.find((entry) => entry.id === event.nodeId);
    if (node === undefined) return treeChanged(event.treeVersion, event.at);
    // Scoped rows cannot supply parent IDs or sibling positions. Reusing a
    // structural event would invent those fields; request a fresh projection.
    if (event.type === 'tree.node.moved' || event.type === 'tree.node.created') {
      return treeChanged(event.treeVersion, event.at);
    }
    return event.type === 'tree.node.renamed'
      ? {...event, label: node.label}
      : event;
  }

  const node = snapshot?.nodes.find((entry) => entry.id === event.nodeId);
  if (node === undefined) {
    return treeChanged(event.treeVersion, event.at);
  }

  switch (event.type) {
    case 'tree.node.moved':
    case 'tree.node.created':
      return {
        ...event,
        parentId: node.parentId,
        position: node.position,
        label: node.label,
      };
    case 'tree.node.renamed':
      return {...event, label: node.label};
    case 'tree.node.visibility':
      return {...event, visible: true};
    default:
      return event;
  }
}
