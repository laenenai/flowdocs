import type {TreeEvent} from './types.js';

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
