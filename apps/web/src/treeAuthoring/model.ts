import {
  ApiError,
  getErrorMessage,
  type DocumentRole,
  type ProjectedTreeNode,
  type ProjectedDocumentTreeSnapshot,
  type TreeGrant,
  type TreeNodeActions,
  type TreeRemoveReason,
} from '../api';

export type {TreeGrant} from '../api';
export type SelectionState = {selectedNodeId: string | null; scrollTop: number};
export type TreeMoveTarget = {parentId: string; position: number};
export type TreeMoveTargets = {
  up: TreeMoveTarget | null;
  down: TreeMoveTarget | null;
  indent: TreeMoveTarget | null;
  outdent: TreeMoveTarget | null;
  parents: TreeMoveTarget[];
};
export type ScopedProviderGrantBatch = {treeGrants: TreeGrant[]};

const EMPTY_ACTIONS: TreeNodeActions = {
  addChild: false,
  rename: false,
  reorder: false,
  reparent: false,
  remove: false,
  removeReason: 'not-owner',
};

/** Non-owner rows get a denial token, never invented policy data. */
export function treeRowActions(node: ProjectedTreeNode): TreeNodeActions {
  return node.authoring?.actions ?? EMPTY_ACTIONS;
}

export function canEditTreeContent(node: ProjectedTreeNode): boolean {
  return node.capabilities?.edit === true;
}

export function preserveTreeSelection(
  previous: SelectionState,
  next: ProjectedDocumentTreeSnapshot,
): SelectionState {
  const visible = new Set(next.nodes.map((node) => node.id));
  return {
    selectedNodeId:
      previous.selectedNodeId !== null && visible.has(previous.selectedNodeId)
        ? previous.selectedNodeId
        : next.rootId ?? next.nodes[0]?.id ?? null,
    scrollTop: previous.scrollTop,
  };
}

function siblings(nodes: ProjectedTreeNode[], parentId: string | null | undefined): ProjectedTreeNode[] {
  return nodes
    .filter((node) => node.parentId === parentId)
    .sort((left, right) => (left.position ?? 0) - (right.position ?? 0) || left.id.localeCompare(right.id));
}

function descendants(nodes: ProjectedTreeNode[], nodeId: string): Set<string> {
  const result = new Set<string>();
  const pending = [nodeId];
  while (pending.length > 0) {
    const parent = pending.shift()!;
    for (const child of nodes.filter((node) => node.parentId === parent)) {
      if (!result.has(child.id)) {
        result.add(child.id);
        pending.push(child.id);
      }
    }
  }
  return result;
}

function subtreeHeight(nodes: ProjectedTreeNode[], rootId: string): number {
  let height = 1;
  for (const child of nodes.filter((node) => node.parentId === rootId)) {
    height = Math.max(height, 1 + subtreeHeight(nodes, child.id));
  }
  return height;
}

function depthOf(byId: Map<string, ProjectedTreeNode>, nodeId: string): number {
  let depth = 1;
  const seen = new Set<string>();
  let current = byId.get(nodeId);
  while (current?.parentId != null && !seen.has(current.id)) {
    seen.add(current.id);
    depth += 1;
    current = byId.get(current.parentId);
  }
  return depth;
}

function admits(target: ProjectedTreeNode, sourceType: string | undefined): boolean {
  return sourceType !== undefined &&
    target.authoring?.addChildren.sectionTypeKeys.includes(sourceType) === true;
}

function crossParentTarget(
  snapshot: ProjectedDocumentTreeSnapshot,
  source: ProjectedTreeNode,
  target: ProjectedTreeNode,
  byId: Map<string, ProjectedTreeNode>,
): TreeMoveTarget | null {
  if (
    source.parentId == null || source.id === target.id || source.parentId === target.id ||
    !admits(target, source.sectionTypeKey)
  ) return null;
  const children = siblings(snapshot.nodes, target.id);
  if (target.authoring?.maxChildren !== null &&
      children.length >= (target.authoring?.maxChildren ?? Number.POSITIVE_INFINITY)) return null;
  if (depthOf(byId, target.id) + subtreeHeight(snapshot.nodes, source.id) > 16) return null;
  return {parentId: target.id, position: children.length};
}

/**
 * Static menu/drag targets using only the returned graph and policy. No
 * manifest is duplicated here; addOptions never substitutes for addChildren.
 */
export function treeMoveTargets(
  snapshot: ProjectedDocumentTreeSnapshot,
  nodeId: string,
): TreeMoveTargets {
  const empty = {up: null, down: null, indent: null, outdent: null, parents: []};
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const source = byId.get(nodeId);
  if (source?.parentId == null || source.authoring === undefined) return empty;
  const actions = treeRowActions(source);
  const currentSiblings = siblings(snapshot.nodes, source.parentId);
  const index = currentSiblings.findIndex((node) => node.id === nodeId);
  if (index < 0) return empty;

  const up = actions.reorder && index > 0
    ? {parentId: source.parentId, position: index - 1}
    : null;
  const down = actions.reorder && index < currentSiblings.length - 1
    ? {parentId: source.parentId, position: index + 1}
    : null;
  if (!actions.reparent) return {up, down, indent: null, outdent: null, parents: []};

  const hidden = descendants(snapshot.nodes, nodeId);
  const parents = snapshot.nodes.flatMap((target) => {
    if (target.id === nodeId || hidden.has(target.id)) return [];
    const candidate = crossParentTarget(snapshot, source, target, byId);
    return candidate === null ? [] : [candidate];
  });
  const previous = currentSiblings[index - 1];
  const indent = previous?.authoring === undefined
    ? null
    : crossParentTarget(snapshot, source, previous, byId);
  const parent = byId.get(source.parentId);
  const grandParentId = parent?.parentId;
  let outdent: TreeMoveTarget | null = null;
  if (grandParentId != null && parent !== undefined) {
    const grandParent = byId.get(grandParentId);
    if (grandParent !== undefined && admits(grandParent, source.sectionTypeKey)) {
      const targetSiblings = siblings(snapshot.nodes, grandParentId);
      const maxChildren = grandParent.authoring?.maxChildren ?? null;
      const parentIndex = targetSiblings.findIndex((node) => node.id === parent.id);
      outdent = maxChildren !== null && targetSiblings.length + 1 > maxChildren
        ? null
        : {parentId: grandParentId, position: parentIndex + 1};
    }
  }
  return {up, down, indent, outdent, parents};
}

const REMOVE_COPY: Record<TreeRemoveReason, string> = {
  root: 'The root section cannot be removed.',
  required: 'Required by this template.',
  'policy-forbidden': 'Removal is forbidden by this template.',
  'required-descendant': 'A required descendant prevents removing this section.',
  'forbidden-descendant': 'A descendant forbids removal by this template.',
  'child-count': 'Removal would violate child-count limits.',
  'invalid-promotion': 'The destination cannot accept every promoted child.',
  'not-owner': 'Only the tree owner may change structure.',
};

export function removeReasonCopy(reason: TreeRemoveReason | null): string | null {
  return reason === null ? null : REMOVE_COPY[reason];
}

export function planScopedProviderGrants(
  treeId: string,
  bucket: string,
  prefix: string,
  role: DocumentRole,
  bindings: readonly {nodeId: string; documentId: string}[],
): ScopedProviderGrantBatch[] {
  const grants = bindings.map<TreeGrant>((binding) => ({
    treeId, bucket, prefix, role,
    nodeId: binding.nodeId,
    documentId: binding.documentId,
  }));
  const batches: ScopedProviderGrantBatch[] = [];
  for (let index = 0; index < grants.length; index += 8) {
    batches.push({treeGrants: grants.slice(index, index + 8)});
  }
  return batches;
}

/** Early abort only; the server's normalized policy and byte checks win. */
export function preflightTreeLabel(label: string): string | null {
  if (label.trim() === '') return 'The section label must not be empty.';
  const normalized = label.normalize('NFC');
  return new TextEncoder().encode(normalized).byteLength > 256
    ? 'The section label exceeds 256 UTF-8 bytes.'
    : null;
}

function errorCode(error: ApiError): string | null {
  if (error.body === null || typeof error.body !== 'object' || Array.isArray(error.body)) return null;
  const code = (error.body as {code?: unknown}).code;
  return typeof code === 'string' ? code : null;
}

/** Closed, bounded mapping; response labels/details are never rendered. */
export function treeAuthoringErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'The outline could not be updated. Try again.';
  if (error.status === 0) return 'You are offline. Reconnect and try again.';
  const code = errorCode(error);
  const byCode: Record<string, string> = {
    TreeForbidden: 'You are not allowed to change this outline.',
    TreeNotFound: 'This section is no longer available. Refresh the outline.',
    TreeVersionRequired: 'The outline version is missing. Refresh and try again.',
    TreeVersionConflict: 'The outline changed after a stale write. Refresh and try again.',
    TreeMigrationDiffConflict: 'The reviewed migration diff changed. Refresh and review again.',
    TreeMigrationRequired: 'Tree migration is required; retry after 30 seconds.',
    TreeMigrationUnrepresentable: 'This tree requires explicit service repair.',
    TreeTemplateUnavailable: 'The pinned template is unavailable. Contact the tree owner.',
    TreeTemplateReferenceInvalid: 'The template or placement reference is invalid.',
    TreeRootMutation: 'The root section cannot be moved or removed.',
    TreeRenameDenied: 'Renaming is forbidden by this template.',
    TreeMoveDenied: 'Moving this section is forbidden by this template.',
    TreeRemoveDenied: 'Removal is forbidden by this template.',
    TreeRequiredPlacementViolation: 'A required section prevents this change.',
    TreeChildBoundsViolation: 'This change would violate child-count limits.',
    TreeChildTypeDenied: 'The destination does not admit this section type.',
    TreePromoteDenied: 'The destination cannot accept every promoted child.',
    TreeCycle: 'A section cannot move beneath itself or create a cycle.',
    TreeDepth: 'This move would exceed the maximum section depth.',
    TreeInvalidPosition: 'The requested section position is invalid.',
    TreeMigrationApprovalRequired: 'Affirmative migration grant review is required.',
    TreeMigrationGrantNotRequired: 'Migration grant review is no longer required. Refresh the outline.',
    YjsUpdateTooLarge: 'The payload is too large for the collaboration server.',
    ReplacePayloadTooLarge: 'The payload is too large for a single replacement.',
    DocumentSizeLimitExceeded: 'The document is too large to accept this change.',
  };
  if (code !== null && byCode[code] !== undefined) return byCode[code];
  if (error.status === 401) return 'Your session expired. Reconnect to continue.';
  if (error.status === 403) return 'You are not allowed to change this outline.';
  if (error.status === 404) return 'The requested section was not found. Refresh the outline.';
  if (error.status === 409) return 'The outline changed. Refresh and try again.';
  if (error.status === 413) return 'The payload is too large.';
  if (error.status === 422 || error.status === 400 || error.status === 428) {
    return 'The outline request is invalid. Refresh and review the fields.';
  }
  if (error.status === 429) return 'Too many requests. Wait and try again.';
  if (error.status >= 500) return 'The outline service is unavailable. Try again later.';
  return getErrorMessage(error).slice(0, 160);
}
