import type {Actor} from '../auth-types.js';
import type {AuthoringInput} from './authoring.js';
import {transactTreeMove} from './authoring.js';
import type {TreeEventBus} from './event-bus.js';
import type {TreeClaims, TreeEvent, VisibleTreeNode} from './types.js';

export type MoveNodeInput = {
  documentId: string;
  nodeId: string;
  parentId: string | null;
  position: number;
  /** The version the caller read; an `If-Match: "tree-N"` value. */
  baseVersion: number;
  actor: Actor;
  claims: TreeClaims;
  bus: TreeEventBus;
  hostRegistry?: AuthoringInput['hostRegistry'];
};

export type MoveNodeResult = {
  treeVersion: number;
  node: VisibleTreeNode;
  from: {parentId: string | null; position: number};
  to: {parentId: string | null; position: number};
  /** Absent for a policy-valid no-op move. */
  event?: TreeEvent;
  /** The global SSE cursor; absent for a no-op move. */
  eventSeq?: number;
};

/** Structural moves use the same pin, policy, graph, lock, and version writer as add/rename/remove. */
export async function moveNode(input: MoveNodeInput): Promise<MoveNodeResult> {
  return transactTreeMove(input);
}
