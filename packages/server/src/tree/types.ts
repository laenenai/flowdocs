/**
 * Document-tree domain types.
 *
 * A tree is content-free structure over section documents. The visibility
 * projection is the security boundary: hidden nodes are omitted, never
 * masked, and a child is visible only when its parent is visible.
 */

import type {DocumentRole} from '../auth-types.js';
import type {TreeContentBond} from '../templates/tree-compile.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import type {TreeAuthoringHint} from '../templates/tree-policy.js';
import type {SectionSeedBlock} from './section-content.js';

export type {TreeDiff, TreeSnapshotSource, TreeSnapshotState} from './snapshot.js';

export const TREE_CAPABILITIES = [
  'read',
  'comment',
  'edit',
  'review',
  'manage_tree',
] as const;

export type TreeCapability = (typeof TREE_CAPABILITIES)[number];

/** Capability grants keyed by role key (base role or named template role). */
export type NodeAcl = Record<string, TreeCapability[]>;

export type TreeGrantBinding = {
  nodeId?: string;
  documentId?: string;
};

/**
 * Projection claims. Pre-cutover calls provide only `role`/`nodeRoles`; exact
 * schema-1 calls also carry the canonical scope and resolved current binding.
 */
export type TreeClaims = {
  role: DocumentRole;
  nodeRoles?: Record<string, string[]>;
  scope?: 'tree-wide' | 'section';
  binding?: TreeGrantBinding;
};

export type TreeNodeRow = {
  id: string;
  documentId: string;
  parentId: string | null;
  position: number;
  kind: 'section';
  label: string;
  contentDocumentId: string | null;
  /** NULL/undefined only for a pre-cutover legacy row. */
  content?: TreeContentBond | null;
  placementKey?: string | null;
  sectionTypeKey?: string | null;
  blocks: SectionSeedBlock[];
  acl: NodeAcl;
};

export type TreeCapabilityDto = Record<TreeCapability, boolean>;

export type VisibleTreeNodeDescriptor = {
  id: string;
  kind: 'section';
  label: string;
  contentDocumentId: string | null;
  content?: TreeContentBond;
  placementKey?: string | null;
  sectionTypeKey?: string | null;
  capabilities?: TreeCapabilityDto;
  /** Present only on visible rows projected for the unbound tree-wide owner. */
  authoring?: TreeAuthoringHint;
};

/** Legacy/tree-wide rows always retain their parent and visible position. */
export type VisibleTreeNode = VisibleTreeNodeDescriptor & {
  parentId: string | null;
  position: number;
};

/** Scoped rows intentionally carry no parent or sibling-position structure. */
export type ScopedVisibleTreeNode = VisibleTreeNodeDescriptor;

export type TreeWideTreeSnapshot = {
  /** Omitted in serialized legacy responses; present only as a type discriminant. */
  scope?: 'tree-wide';
  documentId: string;
  treeVersion: number;
  rootId: string | null;
  nodes: VisibleTreeNode[];
};

export type ScopedTreeSnapshot = {
  scope: 'section';
  documentId: string;
  /** A scoped projection can never carry a global tree version. */
  treeVersion?: never;
  rootId: null;
  nodes: ScopedVisibleTreeNode[];
};

export type TreeSnapshot = TreeWideTreeSnapshot | ScopedTreeSnapshot;

export type TreeEventType =
  | 'tree.node.created'
  | 'tree.node.moved'
  | 'tree.node.renamed'
  | 'tree.node.deleted'
  | 'tree.node.visibility'
  | 'tree.node.acl'
  | 'tree.restored'
  | 'tree.instantiated'
  | 'tree.template.applied'
  | 'tree.changed';

export type TreeEvent = {
  type: TreeEventType;
  treeVersion: number;
  nodeId?: string;
  parentId?: string | null;
  position?: number;
  label?: string;
  previousLabel?: string;
  /** A label-only title edit; the client refreshes the label without remounting editors. */
  labelOnly?: boolean;
  from?: {parentId: string | null; position: number};
  to?: {parentId: string | null; position: number};
  removal?: 'subtree' | 'promote';
  removedNodeIds?: string[];
  promotedNodeIds?: string[];
  retainedContentDocumentIds?: string[];
  visible?: boolean;
  /** Snapshot sequence number a restore reconstructed the tree from. */
  restoredFrom?: number;
  target?: TreeTemplatePin;
  planHash?: string;
  at: string;
};

/**
 * One durable row from `document_tree_events`, with the global SSE cursor.
 * `eventSeq` orders the whole stream; `treeVersion` remains per document.
 */
export type TreeEventRow = {
  eventSeq: number;
  documentId: string;
  treeVersion: number;
  event: TreeEvent;
};

export type TreeVersionConflict = {
  code: 'TreeVersionConflict';
  currentVersion: number;
};

/**
 * Expands a declared capability into the capabilities it implies. The
 * projection stores the expanded set, so callers only need to ask for the
 * capability they want to exercise.
 */
export function expandCapabilities(
  capabilities: Iterable<TreeCapability>,
): Set<TreeCapability> {
  const result = new Set<TreeCapability>();
  for (const capability of capabilities) {
    result.add(capability);
    if (capability === 'comment' || capability === 'edit' || capability === 'review') {
      result.add('read');
    }
    if (capability === 'edit') {
      result.add('comment');
    }
    if (capability === 'manage_tree') {
      result.add('read');
    }
  }
  return result;
}
