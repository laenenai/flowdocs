import {isDeepStrictEqual} from 'node:util';

import {HttpError} from '../types.js';
import type {CompiledTreeNode, TreeContentBond} from './tree-compile.js';
import type {LocalizedText} from './types.js';
import type {
  TreeAuthoringPolicy,
  TreeContentDescriptor,
  TreePlacement,
  TreeTemplateManifest,
} from './tree-manifest.js';

export type TreePolicyNode = Pick<CompiledTreeNode,
  'id' | 'parentId' | 'position' | 'placementKey' | 'sectionTypeKey' | 'content'>;

export type TreeAddOption = {
  sectionTypeKey: string;
  placementKey: string | null;
  label: LocalizedText;
};

export type RemoveReason = 'root' | 'required' | 'policy-forbidden'
  | 'required-descendant' | 'forbidden-descendant' | 'child-count'
  | 'invalid-promotion' | 'not-owner';

export type TreeNodeActions = {
  addChild: boolean;
  rename: boolean;
  reorder: boolean;
  reparent: boolean;
  remove: boolean;
  removeReason: RemoveReason | null;
};

export type TreeAuthoringHint = Omit<TreeAuthoringPolicy, 'addChildren'> & {
  addChildren: {
    mode: 'any' | 'types' | 'none';
    sectionTypeKeys: string[];
  };
  addOptions: TreeAddOption[];
  actions: TreeNodeActions;
};

export type TreeMutationCommand =
  | {
      kind: 'add';
      parentId: string;
      sectionTypeKey: string;
      placementKey: string | null;
      position: number;
      label?: string;
    }
  | {kind: 'rename'; nodeId: string; label: string}
  | {kind: 'move'; nodeId: string; parentId: string | null; position: number}
  | {kind: 'remove'; nodeId: string};

export type TreeMutationPlan = {
  nodes: TreePolicyNode[];
  removal?: 'subtree' | 'promote';
  removedNodeIds?: string[];
  promotedNodeIds?: string[];
  normalizedPosition?: number;
};

const MAX_TREE_DEPTH = 16;
const MAX_TREE_NODES = 128;
const MAX_LABEL_BYTES = 256;

type PlacementEntry = {placement: TreePlacement; parentKey: string | null};
type RemovalCheck = {mode: 'subtree' | 'promote'; reason: RemoveReason | null};

function failure(status: number, code: string, message: string, details?: unknown): never {
  throw new HttpError(status, message, code, details);
}

function reference(message: string): never {
  failure(422, 'TreeTemplateReferenceInvalid', message);
}

function placementIndex(manifest: TreeTemplateManifest): Map<string, PlacementEntry> {
  const result = new Map<string, PlacementEntry>();
  const visit = (placement: TreePlacement, parentKey: string | null): void => {
    result.set(placement.key, {placement, parentKey});
    for (const child of placement.children) visit(child, placement.key);
  };
  visit(manifest.tree.root, null);
  return result;
}

function policyWithoutInitial(
  manifest: TreeTemplateManifest,
  node: Pick<TreePolicyNode, 'parentId' | 'placementKey' | 'sectionTypeKey'>,
): TreeAuthoringPolicy {
  const type = manifest.sectionTypes[node.sectionTypeKey];
  if (type === undefined) reference(`Unknown section type ${node.sectionTypeKey}`);
  const merged = Object.assign({}, manifest.authoring, type.authoring) as TreeAuthoringPolicy;
  if (node.placementKey !== null) {
    const entry = placementIndex(manifest).get(node.placementKey);
    if (entry === undefined) reference(`Unknown placement ${node.placementKey}`);
    if (entry.placement.type !== node.sectionTypeKey) {
      reference(`Placement ${node.placementKey} does not use section type ${node.sectionTypeKey}`);
    }
    Object.assign(merged, entry.placement.authoring);
    delete (merged as TreeAuthoringPolicy & {initial?: string}).initial;
  }
  if (node.parentId === null) {
    merged.presence = 'required';
    merged.removal = 'forbid';
    merged.movable = {reorder: false, reparent: false};
  }
  return merged;
}

/** Resolves baseline → section type → static placement, then root invariants. */
export function resolveTreeAuthoring(
  manifest: TreeTemplateManifest,
  node: TreePolicyNode,
): TreeAuthoringPolicy {
  return policyWithoutInitial(manifest, node);
}

function normalizedAddChildren(policy: TreeAuthoringPolicy, manifest: TreeTemplateManifest) {
  if (policy.addChildren === 'none') {
    return {mode: 'none' as const, sectionTypeKeys: []};
  }
  if (policy.addChildren === 'any') {
    return {mode: 'any' as const, sectionTypeKeys: Object.keys(manifest.sectionTypes)};
  }
  return {mode: 'types' as const, sectionTypeKeys: [...policy.addChildren]};
}

function admits(policy: TreeAuthoringPolicy, sectionTypeKey: string): boolean {
  return policy.addChildren === 'any' || (
    Array.isArray(policy.addChildren) && policy.addChildren.includes(sectionTypeKey)
  );
}

function byId(nodes: readonly TreePolicyNode[]): Map<string, TreePolicyNode> {
  return new Map(nodes.map((node) => [node.id, node]));
}

function childrenOf(nodes: readonly TreePolicyNode[], parentId: string | null): TreePolicyNode[] {
  return nodes.filter((node) => node.parentId === parentId)
    .sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
}

function descendantIds(nodes: readonly TreePolicyNode[], nodeId: string): string[] {
  const result: string[] = [];
  const pending = [nodeId];
  const seen = new Set<string>();
  while (pending.length > 0) {
    const parentId = pending.shift()!;
    for (const child of childrenOf(nodes, parentId)) {
      if (seen.has(child.id)) failure(422, 'TreeCycle', 'The tree contains a cycle');
      seen.add(child.id);
      result.push(child.id);
      pending.push(child.id);
    }
  }
  return result;
}

function staticParentMatches(
  manifest: TreeTemplateManifest,
  parent: TreePolicyNode,
  child: TreePolicyNode,
): boolean {
  if (child.placementKey === null || parent.placementKey === null) return false;
  const childEntry = placementIndex(manifest).get(child.placementKey);
  return childEntry?.parentKey === parent.placementKey;
}

function position(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    failure(422, 'TreeInvalidPosition', 'position must be a non-negative safe integer');
  }
  return value;
}

function label(value: string): string {
  if (typeof value !== 'string' || value.trim() === '' || Buffer.byteLength(value, 'utf8') > MAX_LABEL_BYTES) {
    failure(422, 'InvalidRequest', `label must be non-empty and at most ${MAX_LABEL_BYTES} UTF-8 bytes`);
  }
  return value;
}

function includedStaticChildren(placement: TreePlacement): TreePlacement[] {
  return placement.children.filter((child) => {
    if (child.authoring?.initial !== undefined) return child.authoring.initial === 'included';
    // Required placements cannot declare initial. Optional static placements
    // always declare it explicitly in a validated schema-3 manifest.
    return true;
  });
}

function syntheticContent(
  manifest: TreeTemplateManifest,
  placementKey: string | null,
  sectionTypeKey: string,
): TreeContentBond {
  const placement = placementKey === null ? undefined : placementIndex(manifest).get(placementKey)?.placement;
  const descriptor = placement?.content ?? manifest.sectionTypes[sectionTypeKey]?.content;
  if (descriptor === undefined) reference(`Unknown section type ${sectionTypeKey}`);
  if (descriptor.kind === 'host') {
    return structuredClone({
      kind: 'host', hostType: descriptor.hostType, hostConfig: descriptor.hostConfig,
      ...(descriptor.hostRoleExpectations === undefined
        ? {}
        : {hostRoleExpectations: descriptor.hostRoleExpectations}),
    });
  }
  return {
    kind: 'document',
    template: descriptor.template === undefined ? null : {
      id: descriptor.template.id,
      version: descriptor.template.version,
      manifestHash: 'resolved-by-transactional-writer',
    },
  };
}

function assertInitialContent(
  manifest: TreeTemplateManifest,
  node: TreePolicyNode,
): void {
  const type = manifest.sectionTypes[node.sectionTypeKey];
  if (type === undefined) reference(`Unknown section type ${node.sectionTypeKey}`);
  const placement = node.placementKey === null
    ? undefined
    : placementIndex(manifest).get(node.placementKey)?.placement;
  if (node.placementKey !== null && placement === undefined) {
    reference(`Unknown placement ${node.placementKey}`);
  }
  const descriptor: TreeContentDescriptor = placement?.content ?? type.content;
  if (descriptor.kind === 'host') {
    const expected: TreeContentBond = {
      kind: 'host', hostType: descriptor.hostType, hostConfig: descriptor.hostConfig,
      ...(descriptor.hostRoleExpectations === undefined
        ? {}
        : {hostRoleExpectations: descriptor.hostRoleExpectations}),
    };
    if (!isDeepStrictEqual(node.content, expected)) {
      reference(`Node ${node.id} does not match its pinned host content descriptor`);
    }
    return;
  }
  if (node.content.kind !== 'document') {
    reference(`Node ${node.id} must contain a document bond`);
  }
  if (descriptor.template === undefined) {
    if (node.content.template !== null) {
      reference(`Node ${node.id} has an unexpected nested template pin`);
    }
    return;
  }
  const pin = node.content.template;
  if (
    pin === null || pin.id !== descriptor.template.id ||
    pin.version !== descriptor.template.version ||
    typeof pin.manifestHash !== 'string' || pin.manifestHash === ''
  ) {
    reference(`Node ${node.id} does not match its exact nested template pin`);
  }
}

/** Validates every final-state structural, provenance, depth, count, and admission invariant. */
export function assertValidTreeGraph(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
): void {
  if (nodes.length === 0) failure(409, 'TreeRequiredPlacementViolation', 'The tree root is required', {removeReason: 'root'});
  if (nodes.length > MAX_TREE_NODES) {
    failure(409, 'TreeChildBoundsViolation', `A live tree cannot exceed ${MAX_TREE_NODES} nodes`, {limit: MAX_TREE_NODES});
  }
  const index = placementIndex(manifest);
  const ids = new Set<string>();
  const map = new Map<string, TreePolicyNode>();
  for (const node of nodes) {
    if (ids.has(node.id)) failure(422, 'TreeCycle', `Duplicate node id ${node.id}`);
    ids.add(node.id);
    map.set(node.id, node);
  }
  for (const node of nodes) {
    // Full resolution also checks the section-type/placement pairing.
    resolveTreeAuthoring(manifest, node);
    assertInitialContent(manifest, node);
    if (!Number.isSafeInteger(node.position) || node.position < 0) {
      failure(422, 'TreeInvalidPosition', `Node ${node.id} has an invalid position`);
    }
    if (node.parentId !== null && !map.has(node.parentId)) {
      failure(404, 'TreeNotFound', `Parent not found for node ${node.id}`);
    }
    if (node.placementKey === null && node.parentId !== null) {
      const policy = resolveTreeAuthoring(manifest, node);
      if (policy.presence === 'required') {
        failure(409, 'TreeRequiredPlacementViolation', 'Required section types belong to unique static placements');
      }
    }
  }

  const roots = nodes.filter((node) => node.parentId === null);
  if (roots.length !== 1) failure(422, 'TreeCycle', 'A tree must have exactly one root');
  const root = roots[0]!;
  if (root.placementKey !== manifest.tree.root.key || root.sectionTypeKey !== manifest.tree.root.type) {
    failure(409, 'TreeRootMutation', 'The live root does not match the pinned root placement');
  }

  for (const node of nodes) {
    const chain = new Set<string>();
    let current: TreePolicyNode | undefined = node;
    let depth = 0;
    while (current !== undefined) {
      if (chain.has(current.id)) failure(422, 'TreeCycle', 'The tree contains a cycle');
      chain.add(current.id);
      depth += 1;
      if (depth > MAX_TREE_DEPTH) {
        failure(422, 'TreeDepth', `Section depth cannot exceed ${MAX_TREE_DEPTH}`, {limit: MAX_TREE_DEPTH});
      }
      current = current.parentId === null ? undefined : map.get(current.parentId);
    }
    if (current === undefined && node.parentId !== null && !chain.has(root.id)) {
      failure(422, 'TreeCycle', 'Every node must descend from the root');
    }
    if (node.id !== root.id && !chain.has(root.id)) {
      failure(422, 'TreeCycle', 'Every node must descend from the root');
    }
  }

  const staticCounts = new Map<string, number>();
  for (const node of nodes) {
    if (node.placementKey !== null) {
      staticCounts.set(node.placementKey, (staticCounts.get(node.placementKey) ?? 0) + 1);
    }
  }
  for (const [key, entry] of index) {
    const count = staticCounts.get(key) ?? 0;
    const sample: TreePolicyNode = {
      id: `policy-${key}`, parentId: entry.parentKey === null ? null : 'policy-parent',
      position: 0, placementKey: key, sectionTypeKey: entry.placement.type,
      content: syntheticContent(manifest, key, entry.placement.type),
    };
    const required = key === manifest.tree.root.key || resolveTreeAuthoring(manifest, sample).presence === 'required';
    if ((required && count !== 1) || count > 1) {
      failure(
        409,
        required ? 'TreeRequiredPlacementViolation' : 'TreePlacementConflict',
        required ? `Required placement ${key} must exist exactly once` : `Placement ${key} is already present`,
        {removeReason: 'required'},
      );
    }
  }

  for (const parent of nodes) {
    const siblings = childrenOf(nodes, parent.parentId);
    const expectedPosition = siblings.findIndex((node) => node.id === parent.id);
    if (expectedPosition !== parent.position) {
      failure(422, 'TreeInvalidPosition', 'Sibling positions must be zero-based and contiguous');
    }
    const policy = resolveTreeAuthoring(manifest, parent);
    const children = childrenOf(nodes, parent.id);
    if (children.length < policy.minChildren || (policy.maxChildren !== null && children.length > policy.maxChildren)) {
      failure(409, 'TreeChildBoundsViolation', `Child bounds are violated beneath ${parent.id}`);
    }
    for (const child of children) {
      if (child.id === parent.id) failure(422, 'TreeCycle', 'A node cannot parent itself');
      if (staticParentMatches(manifest, parent, child)) continue;
      if (!admits(policy, child.sectionTypeKey)) {
        failure(409, 'TreeChildTypeDenied', `Parent ${parent.id} does not admit ${child.sectionTypeKey}`);
      }
    }
  }
}

function addReferences(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  command: Extract<TreeMutationCommand, {kind: 'add'}>,
): {parent: TreePolicyNode; entry: PlacementEntry | null; policy: TreeAuthoringPolicy} {
  const parent = byId(nodes).get(command.parentId);
  if (parent === undefined) failure(404, 'TreeNotFound', `Target section not found: ${command.parentId}`);
  const type = manifest.sectionTypes[command.sectionTypeKey];
  if (type === undefined) reference(`Unknown section type ${command.sectionTypeKey}`);
  let entry: PlacementEntry | null = null;
  if (command.placementKey !== null) {
    entry = placementIndex(manifest).get(command.placementKey) ?? null;
    if (entry === null) reference(`Unknown placement ${command.placementKey}`);
    if (entry.placement.type !== command.sectionTypeKey) {
      reference(`Placement ${command.placementKey} does not use section type ${command.sectionTypeKey}`);
    }
    if (entry.parentKey === null || nodes.some((node) => node.placementKey === command.placementKey)) {
      failure(409, 'TreePlacementConflict', `Placement ${command.placementKey} is required or already present`);
    }
    const declaredParent = nodes.find((node) => node.placementKey === entry!.parentKey);
    if (declaredParent?.id !== command.parentId) {
      failure(409, 'TreePlacementConflict', `Placement ${command.placementKey} cannot be added beneath ${command.parentId}`);
    }
  }
  const policy = resolveTreeAuthoring(manifest, {
    id: '__add', parentId: command.parentId, position: 0,
    placementKey: command.placementKey, sectionTypeKey: command.sectionTypeKey,
    content: syntheticContent(manifest, command.placementKey, command.sectionTypeKey),
  });
  if (policy.presence === 'required') {
    failure(409, 'TreePlacementConflict', 'A required static placement cannot be added as an ordinary section');
  }
  return {parent, entry, policy};
}

function assertParentAddAdmission(policy: TreeAuthoringPolicy, sectionTypeKey: string): void {
  if (policy.addChildren === 'none') {
    failure(409, 'TreeAddDenied', 'New child additions are disabled for this parent or type');
  }
  if (!admits(policy, sectionTypeKey)) {
    failure(409, 'TreeChildTypeDenied', `The target parent does not admit ${sectionTypeKey}`);
  }
}

function addSubtree(
  manifest: TreeTemplateManifest,
  entry: PlacementEntry | null,
  sectionTypeKey: string,
  parentId: string,
  firstPosition: number,
): TreePolicyNode[] {
  const result: TreePolicyNode[] = [];
  let sequence = 0;
  const nextId = (): string => `__added-${sequence++}`;
  const visit = (
    placementKey: string | null,
    typeKey: string,
    parent: string,
    positionValue: number,
    placement: TreePlacement | null,
  ): void => {
    const id = nextId();
    result.push({
      id, parentId: parent, position: positionValue, placementKey, sectionTypeKey: typeKey,
      content: syntheticContent(manifest, placementKey, typeKey),
    });
    if (placement !== null) {
      includedStaticChildren(placement).forEach((child, index) => {
        visit(child.key, child.type, id, index, child);
      });
    }
  };
  visit(entry?.placement.key ?? null, sectionTypeKey, parentId, firstPosition, entry?.placement ?? null);
  return result;
}

function normalizeAfterAdd(
  nodes: readonly TreePolicyNode[],
  additions: readonly TreePolicyNode[],
  parentId: string,
  normalizedPosition: number,
): TreePolicyNode[] {
  const root = additions[0]!;
  const withoutRoot = additions.slice(1);
  const siblings = childrenOf(nodes, parentId).map((node) => ({...node}));
  siblings.splice(normalizedPosition, 0, {...root});
  const positions = new Map(siblings.map((node, index) => [node.id, index]));
  return [
    ...nodes.map((node) => node.parentId === parentId ? {...node, position: positions.get(node.id)!} : {...node}),
    {...root, position: normalizedPosition},
    ...withoutRoot.map((node) => ({...node})),
  ];
}

function removalCheck(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  node: TreePolicyNode,
): RemovalCheck {
  if (node.parentId === null) return {mode: 'subtree', reason: 'root'};
  const policy = resolveTreeAuthoring(manifest, node);
  if (policy.presence === 'required') return {mode: policy.removal === 'promote' ? 'promote' : 'subtree', reason: 'required'};
  if (policy.removal === 'forbid') return {mode: 'subtree', reason: 'policy-forbidden'};
  if (policy.removal === 'promote') {
    const parent = byId(nodes).get(node.parentId)!;
    const parentPolicy = resolveTreeAuthoring(manifest, parent);
    const count = childrenOf(nodes, node.parentId).length - 1 + childrenOf(nodes, node.id).length;
    if (count < parentPolicy.minChildren || (parentPolicy.maxChildren !== null && count > parentPolicy.maxChildren)) {
      return {mode: 'promote', reason: 'child-count'};
    }
    for (const child of childrenOf(nodes, node.id)) {
      if (!admits(parentPolicy, child.sectionTypeKey)) return {mode: 'promote', reason: 'invalid-promotion'};
    }
    return {mode: 'promote', reason: null};
  }

  const descendants = descendantIds(nodes, node.id).map((id) => byId(nodes).get(id)!);
  if (descendants.some((entry) => resolveTreeAuthoring(manifest, entry).presence === 'required')) {
    return {mode: 'subtree', reason: 'required-descendant'};
  }
  if (descendants.some((entry) => resolveTreeAuthoring(manifest, entry).removal === 'forbid')) {
    return {mode: 'subtree', reason: 'forbidden-descendant'};
  }
  const parentPolicy = resolveTreeAuthoring(manifest, byId(nodes).get(node.parentId)!);
  const remaining = childrenOf(nodes, node.parentId).length - 1;
  if (remaining < parentPolicy.minChildren) return {mode: 'subtree', reason: 'child-count'};
  return {mode: 'subtree', reason: null};
}

function assertRemovalAllowed(check: RemovalCheck): void {
  if (check.reason === null) return;
  const details = {removeReason: check.reason};
  switch (check.reason) {
    case 'root': failure(409, 'TreeRootMutation', 'The root cannot be removed', details);
    case 'required': failure(409, 'TreeRequiredPlacementViolation', 'A required placement cannot be removed', details);
    case 'policy-forbidden': failure(409, 'TreeRemoveDenied', 'Removal is forbidden by the pinned template', details);
    case 'required-descendant': failure(409, 'TreeRequiredPlacementViolation', 'A required descendant prevents subtree removal', details);
    case 'forbidden-descendant': failure(409, 'TreeRemoveDenied', 'A forbidden descendant prevents subtree removal', details);
    case 'child-count': failure(409, 'TreeChildBoundsViolation', 'Removal violates child-count bounds', details);
    case 'invalid-promotion': failure(409, 'TreePromoteDenied', 'The target parent cannot admit every promoted child', details);
    case 'not-owner': failure(403, 'TreeForbidden', 'Only the reserved tree owner can remove sections', details);
  }
}

function normalizedMove(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  command: Extract<TreeMutationCommand, {kind: 'move'}>,
): TreeMutationPlan {
  const requestedPosition = position(command.position);
  const map = byId(nodes);
  const node = map.get(command.nodeId);
  if (node === undefined) failure(404, 'TreeNotFound', `Section not found: ${command.nodeId}`);
  if (node.parentId === null || command.parentId === null) {
    failure(409, 'TreeRootMutation', 'The root cannot be moved or replaced');
  }
  const policy = resolveTreeAuthoring(manifest, node);
  const sameParent = node.parentId === command.parentId;
  if (sameParent) {
    if (!policy.movable.reorder) failure(409, 'TreeMoveDenied', 'Reordering is forbidden by the pinned template');
  } else if (!policy.movable.reparent) {
    failure(409, 'TreeMoveDenied', 'Reparenting is forbidden by the pinned template');
  }
  const parent = map.get(command.parentId);
  if (parent === undefined) failure(404, 'TreeNotFound', `Target section not found: ${command.parentId}`);
  let cursor: string | null = command.parentId;
  const ancestry = new Set<string>();
  while (cursor !== null) {
    if (cursor === node.id || ancestry.has(cursor)) failure(422, 'TreeCycle', 'A section cannot move beneath itself or its descendant');
    ancestry.add(cursor);
    cursor = map.get(cursor)?.parentId ?? null;
  }
  const targetSiblings = childrenOf(nodes, command.parentId).filter((entry) => entry.id !== node.id);
  const normalizedPosition = Math.min(requestedPosition, targetSiblings.length);
  if (!sameParent) {
    const sourceParent = map.get(node.parentId)!;
    const sourcePolicy = resolveTreeAuthoring(manifest, sourceParent);
    if (childrenOf(nodes, sourceParent.id).length - 1 < sourcePolicy.minChildren) {
      failure(409, 'TreeChildBoundsViolation', 'The move violates source child-count bounds');
    }
    const targetPolicy = resolveTreeAuthoring(manifest, parent);
    if (!admits(targetPolicy, node.sectionTypeKey)) {
      failure(409, 'TreeChildTypeDenied', `The target parent does not admit ${node.sectionTypeKey}`);
    }
    if (targetPolicy.maxChildren !== null && targetSiblings.length + 1 > targetPolicy.maxChildren) {
      failure(409, 'TreeChildBoundsViolation', 'The move violates target child-count bounds');
    }
  }

  const result = nodes.map((entry) => ({...entry}));
  const target = childrenOf(result, command.parentId).filter((entry) => entry.id !== node.id);
  target.splice(normalizedPosition, 0, result.find((entry) => entry.id === node.id)!);
  const targetPositions = new Map(target.map((entry, index) => [entry.id, index]));
  const moved = result.find((entry) => entry.id === node.id)!;
  moved.parentId = command.parentId;
  for (const entry of target) entry.position = targetPositions.get(entry.id)!;
  if (!sameParent) {
    childrenOf(result, node.parentId).filter((entry) => entry.id !== node.id).forEach((entry, index) => {
      entry.position = index;
    });
  }
  return {nodes: result, normalizedPosition: sameParent && normalizedPosition === node.position ? node.position : normalizedPosition};
}

/** Produces the exact validated, normalized structural projection used by transactional writers. */
export function planTreeMutation(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  command: TreeMutationCommand,
): TreeMutationPlan {
  assertValidTreeGraph(manifest, nodes);
  if (command.kind === 'rename') {
    const node = byId(nodes).get(command.nodeId);
    if (node === undefined) failure(404, 'TreeNotFound', `Section not found: ${command.nodeId}`);
    label(command.label);
    if (!resolveTreeAuthoring(manifest, node).renamable) {
      failure(409, 'TreeRenameDenied', 'Renaming is forbidden by the pinned template');
    }
    return {nodes: nodes.map((entry) => ({...entry}))};
  }
  if (command.kind === 'move') {
    const plan = normalizedMove(manifest, nodes, command);
    assertValidTreeGraph(manifest, plan.nodes);
    return plan;
  }
  if (command.kind === 'add') {
    const requestedPosition = position(command.position);
    const {parent, entry, policy} = addReferences(manifest, nodes, command);
    if (command.label !== undefined) label(command.label);
    assertParentAddAdmission(resolveTreeAuthoring(manifest, parent), command.sectionTypeKey);
    if (command.label !== undefined && !policy.renamable) {
      failure(409, 'TreeRenameDenied', 'A custom creation label is forbidden by the pinned template');
    }
    const siblings = childrenOf(nodes, parent.id);
    const parentPolicy = resolveTreeAuthoring(manifest, parent);
    if (parentPolicy.maxChildren !== null && siblings.length + 1 > parentPolicy.maxChildren) {
      failure(409, 'TreeChildBoundsViolation', 'The add violates target child-count bounds');
    }
    const normalizedPosition = Math.min(requestedPosition, siblings.length);
    const additions = addSubtree(manifest, entry, command.sectionTypeKey, parent.id, normalizedPosition);
    if (nodes.length + additions.length > MAX_TREE_NODES) {
      failure(409, 'TreeChildBoundsViolation', `A live tree cannot exceed ${MAX_TREE_NODES} nodes`, {limit: MAX_TREE_NODES});
    }
    const result = normalizeAfterAdd(nodes, additions, parent.id, normalizedPosition);
    assertValidTreeGraph(manifest, result);
    return {nodes: result, normalizedPosition};
  }

  const node = byId(nodes).get(command.nodeId);
  if (node === undefined) failure(404, 'TreeNotFound', `Section not found: ${command.nodeId}`);
  const check = removalCheck(manifest, nodes, node);
  assertRemovalAllowed(check);
  const removedNodeIds = check.mode === 'subtree' ? [node.id, ...descendantIds(nodes, node.id)] : [node.id];
  const promotedNodeIds = check.mode === 'promote' ? childrenOf(nodes, node.id).map((entry) => entry.id) : [];
  const result = nodes.filter((entry) => !removedNodeIds.includes(entry.id)).map((entry) => ({...entry}));
  if (check.mode === 'promote') {
    const siblingSource = childrenOf(nodes, node.parentId).filter((entry) => entry.id !== node.id);
    const siblings = siblingSource.map((entry) => result.find((candidate) => candidate.id === entry.id)!);
    const promoted = childrenOf(nodes, node.id).map((entry) => result.find((candidate) => candidate.id === entry.id)!);
    const insertion = childrenOf(nodes, node.parentId).findIndex((entry) => entry.id === node.id);
    siblings.splice(insertion, 0, ...promoted);
    siblings.forEach((entry, index) => {
      entry.parentId = node.parentId;
      entry.position = index;
    });
  } else {
    childrenOf(result, node.parentId).forEach((entry, index) => { entry.position = index; });
  }
  assertValidTreeGraph(manifest, result);
  return {nodes: result, removal: check.mode, removedNodeIds, promotedNodeIds};
}

export function validateTreeMutation(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  command: TreeMutationCommand,
): {removal?: 'subtree' | 'promote'; normalizedPosition?: number} {
  const plan = planTreeMutation(manifest, nodes, command);
  return {
    ...(plan.removal === undefined ? {} : {removal: plan.removal}),
    ...(plan.normalizedPosition === undefined ? {} : {normalizedPosition: plan.normalizedPosition}),
  };
}

function optionFitsFinalGraph(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  parent: TreePolicyNode,
  option: TreeAddOption,
): boolean {
  const entry = option.placementKey === null
    ? null
    : placementIndex(manifest).get(option.placementKey) ?? null;
  const additions = addSubtree(
    manifest, entry, option.sectionTypeKey, parent.id, 0,
  );
  if (nodes.length + additions.length > MAX_TREE_NODES) return false;
  const occupied = new Set(nodes.map((node) => node.placementKey).filter((key) => key !== null));
  if (additions.some((node) => node.placementKey !== null && occupied.has(node.placementKey))) return false;
  const depths = new Map<string, number>();
  let subtreeHeight = 0;
  // addSubtree is root-first, so every new parent depth is already known.
  for (const addition of additions) {
    const depth = addition.parentId === parent.id ? 1 : depths.get(addition.parentId!)! + 1;
    depths.set(addition.id, depth);
    subtreeHeight = Math.max(subtreeHeight, depth);
  }
  let parentDepth = 0;
  let cursor: TreePolicyNode | undefined = parent;
  const seen = new Set<string>();
  while (cursor !== undefined) {
    if (seen.has(cursor.id)) failure(422, 'TreeCycle', 'The tree contains a cycle');
    seen.add(cursor.id);
    parentDepth += 1;
    cursor = cursor.parentId === null ? undefined : byId(nodes).get(cursor.parentId);
  }
  return parentDepth + subtreeHeight <= MAX_TREE_DEPTH;
}

function addOptions(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  parent: TreePolicyNode,
): TreeAddOption[] {
  const parentPolicy = resolveTreeAuthoring(manifest, parent);
  const children = childrenOf(nodes, parent.id);
  if (parentPolicy.maxChildren !== null && children.length >= parentPolicy.maxChildren) return [];
  if (parentPolicy.addChildren === 'none' || nodes.length >= MAX_TREE_NODES) return [];
  const options: TreeAddOption[] = [];
  if (parentPolicy.addChildren === 'any') {
    for (const [sectionTypeKey, type] of Object.entries(manifest.sectionTypes)) {
      const policy = resolveTreeAuthoring(manifest, {
        id: '__option', parentId: parent.id, position: 0,
        placementKey: null, sectionTypeKey, content: syntheticContent(manifest, null, sectionTypeKey),
      });
      if (policy.presence === 'optional') options.push({sectionTypeKey, placementKey: null, label: type.label});
    }
  } else {
    for (const sectionTypeKey of parentPolicy.addChildren) {
      const type = manifest.sectionTypes[sectionTypeKey];
      if (type === undefined) continue;
      const policy = resolveTreeAuthoring(manifest, {
        id: '__option', parentId: parent.id, position: 0,
        placementKey: null, sectionTypeKey, content: syntheticContent(manifest, null, sectionTypeKey),
      });
      if (policy.presence === 'optional') options.push({sectionTypeKey, placementKey: null, label: type.label});
    }
  }
  if (parent.placementKey !== null) {
    const manifestParent = placementIndex(manifest).get(parent.placementKey)?.placement;
    for (const placement of manifestParent?.children ?? []) {
      if (nodes.some((node) => node.placementKey === placement.key)) continue;
      const policy = resolveTreeAuthoring(manifest, {
        id: '__option', parentId: parent.id, position: 0,
        placementKey: placement.key, sectionTypeKey: placement.type,
        content: syntheticContent(manifest, placement.key, placement.type),
      });
      if (policy.presence !== 'optional' || !admits(parentPolicy, placement.type)) continue;
      const additions = addSubtree(manifest, {placement, parentKey: parent.placementKey}, placement.type, parent.id, 0);
      if (nodes.length + additions.length > MAX_TREE_NODES) continue;
      options.push({sectionTypeKey: placement.type, placementKey: placement.key, label: placement.label});
    }
  }
  return options.filter((option) => optionFitsFinalGraph(manifest, nodes, parent, option));
}

/** Computes owner-facing normalized admission, legal new adds, and action reasons. */
export function getTreeAuthoringHint(
  manifest: TreeTemplateManifest,
  nodes: readonly TreePolicyNode[],
  nodeId: string,
): TreeAuthoringHint {
  const node = byId(nodes).get(nodeId);
  if (node === undefined) failure(404, 'TreeNotFound', `Section not found: ${nodeId}`);
  const policy = resolveTreeAuthoring(manifest, node);
  const removal = removalCheck(manifest, nodes, node);
  const options = addOptions(manifest, nodes, node);
  const {addChildren: _policyAddChildren, ...base} = policy;
  const root = node.parentId === null;
  let removalReason = removal.reason;
  if (removalReason === null) {
    try {
      assertValidTreeGraph(manifest, planTreeMutation(manifest, nodes, {kind: 'remove', nodeId}).nodes);
    } catch (error) {
      const code = (error as {code?: string}).code;
      if (code === 'TreeChildBoundsViolation') removalReason = 'child-count';
      else if (code === 'TreePromoteDenied' || code === 'TreeChildTypeDenied' || code === 'TreeDepth') removalReason = 'invalid-promotion';
      else throw error;
    }
  }
  return {
    ...base,
    addChildren: normalizedAddChildren(policy, manifest),
    addOptions: options,
    actions: {
      addChild: options.length > 0,
      rename: policy.renamable,
      reorder: !root && policy.movable.reorder,
      reparent: !root && policy.movable.reparent,
      remove: removalReason === null,
      removeReason: removalReason,
    },
  };
}
