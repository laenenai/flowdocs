/**
 * Immutable tree-snapshot model, version 1.
 *
 * One snapshot records the structural tree and every node's section-owned block
 * rows at a tree version. It is audit data only and is never consulted as a
 * second authorization authority.
 */
import {isDeepStrictEqual} from 'node:util';

import type {TreeContentBond} from '../templates/tree-compile.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {selectExactNodeAcl} from '../templates/exact-acl.js';
import {resolveTreeAuthoring} from '../templates/tree-policy.js';
import type {
  TreeAuthoringPolicy,
  TreeTemplateManifest,
} from '../templates/tree-manifest.js';
import {HttpError} from '../types.js';
import type {SectionSeedBlock} from './section-content.js';
import {TREE_CAPABILITIES, type NodeAcl, type TreeNodeRow} from './types.js';

export type SnapshotSectionBlock = SectionSeedBlock;

export type SnapshotNode = {
  id: string;
  parentId: string | null;
  position: number;
  kind: 'section';
  label: string;
  contentDocumentId: string | null;
  content: TreeContentBond;
  placementKey: string | null;
  sectionTypeKey: string;
  blocks: SnapshotSectionBlock[];
  authoring: TreeAuthoringPolicy;
  acl: NodeAcl;
};

export type TreeSnapshot = {
  kind: 'tree-snapshot';
  version: 1;
  rootId: string;
  template: TreeTemplatePin;
  nodes: SnapshotNode[];
};

export type TreeSnapshotSource = 'mutation' | 'restore' | 'instantiate';

/** Compatibility alias for callers that used the old union name. */
export type TreeSnapshotState = TreeSnapshot;

export type TreeDiff = {
  added: string[];
  removed: string[];
  moved: string[];
  renamed: string[];
  contentChanged: string[];
  templateChanged: boolean;
  policyChanged: string[];
  capabilitiesChanged: string[];
};

const MAX_TREE_DEPTH = 16;
const CAPABILITIES = new Set<string>(TREE_CAPABILITIES);

function invalidSnapshot(): HttpError {
  return new HttpError(409, 'The recorded tree snapshot is invalid', 'TreeSnapshotInvalid');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validPin(value: unknown): value is TreeTemplatePin {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).every((key) => ['id', 'version', 'manifestHash'].includes(key)) &&
    typeof value.id === 'string' && value.id !== '' &&
    typeof value.version === 'string' && /^\d+\.\d+\.\d+$/.test(value.version) &&
    typeof value.manifestHash === 'string' && value.manifestHash !== '';
}

function validContentBond(value: unknown): value is TreeContentBond {
  if (!isPlainObject(value)) return false;
  if (value.kind === 'document') {
    return Object.keys(value).length === 1;
  }
  if (value.kind !== 'host') return false;
  if (!Object.keys(value).every((key) =>
    ['kind', 'hostType', 'hostConfig', 'hostRoleExpectations'].includes(key),
  )) return false;
  if (typeof value.hostType !== 'string' || value.hostType.trim() === '') return false;
  if (!isPlainObject(value.hostConfig)) return false;
  const expectations = value.hostRoleExpectations;
  if (expectations === undefined) return true;
  if (!isPlainObject(expectations)) return false;
  return Object.keys(expectations).every((key) => key === 'read' || key === 'edit') &&
    (['read', 'edit'] as const).every((key) => {
      const roles = expectations[key];
      return roles === undefined || (
        Array.isArray(roles) && roles.every((role) => typeof role === 'string' && role !== '')
      );
    });
}

function validAuthoring(value: unknown): value is TreeAuthoringPolicy {
  if (!isPlainObject(value)) return false;
  if (!Object.keys(value).every((key) => [
    'presence', 'removal', 'addChildren', 'minChildren', 'maxChildren', 'renamable', 'movable',
  ].includes(key))) return false;
  if (value.presence !== 'required' && value.presence !== 'optional') return false;
  if (value.removal !== 'subtree' && value.removal !== 'promote' && value.removal !== 'forbid') return false;
  if (value.addChildren !== 'any' && value.addChildren !== 'none' && !(
    Array.isArray(value.addChildren) &&
    value.addChildren.every((key) => typeof key === 'string' && key !== '')
  )) return false;
  if (!Number.isSafeInteger(value.minChildren) || (value.minChildren as number) < 0) return false;
  if (value.maxChildren !== null && (!Number.isSafeInteger(value.maxChildren) || (value.maxChildren as number) < 0)) return false;
  if (typeof value.renamable !== 'boolean' || !isPlainObject(value.movable)) return false;
  if (!Object.keys(value.movable).every((key) => key === 'reorder' || key === 'reparent')) return false;
  return typeof value.movable.reorder === 'boolean' && typeof value.movable.reparent === 'boolean';
}

function validAcl(value: unknown): value is NodeAcl {
  if (!isPlainObject(value)) return false;
  return Object.entries(value).every(([role, capabilities]) =>
    role !== '' && Array.isArray(capabilities) && capabilities.every((entry) =>
      typeof entry === 'string' && CAPABILITIES.has(entry),
    ),
  );
}

function validBlocks(value: unknown): value is SnapshotSectionBlock[] {
  if (!Array.isArray(value)) return false;
  let previous = -1;
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const block of value) {
    if (!isPlainObject(block)) return false;
    if (!Object.keys(block).every((key) => [
      'blockId', 'blockKey', 'blockType', 'ordinal', 'label', 'instructions',
      'required', 'readonly', 'locked',
    ].includes(key))) return false;
    if (
      typeof block.blockId !== 'string' || block.blockId === '' || ids.has(block.blockId) ||
      typeof block.blockKey !== 'string' || block.blockKey === '' || keys.has(block.blockKey) ||
      typeof block.blockType !== 'string' ||
      !Number.isSafeInteger(block.ordinal) || (block.ordinal as number) <= previous ||
      block.label === undefined ||
      (block.instructions !== null && block.instructions === undefined) ||
      typeof block.required !== 'boolean' ||
      typeof block.readonly !== 'boolean' ||
      typeof block.locked !== 'boolean'
    ) return false;
    ids.add(block.blockId);
    keys.add(block.blockKey);
    previous = block.ordinal as number;
  }
  return true;
}

export function buildTreeSnapshot(
  rows: readonly TreeNodeRow[],
  current: {
    source: TreeSnapshotSource;
    template: TreeTemplatePin;
    manifest: TreeTemplateManifest;
  },
): TreeSnapshot {
  const root = rows.find((row) => row.parentId === null);
  if (root === undefined) throw new Error('Tree has no root');
  return {
    kind: 'tree-snapshot',
    version: 1,
    template: {...current.template},
    rootId: root.id,
    nodes: rows.map((row) => {
      if (
        row.content === null || row.content === undefined ||
        row.sectionTypeKey === null || row.sectionTypeKey === undefined ||
        row.blocks === undefined
      ) {
        throw new Error(`Pinned tree node ${row.id} has incomplete provenance`);
      }
      const policyNode = {
        id: row.id,
        parentId: row.parentId,
        position: row.position,
        placementKey: row.placementKey ?? null,
        sectionTypeKey: row.sectionTypeKey,
        content: row.content,
      };
      return {
        id: row.id,
        parentId: row.parentId,
        position: row.position,
        kind: row.kind,
        label: row.label,
        contentDocumentId: row.contentDocumentId,
        content: structuredClone(row.content),
        placementKey: row.placementKey ?? null,
        sectionTypeKey: row.sectionTypeKey,
        blocks: structuredClone(row.blocks),
        authoring: resolveTreeAuthoring(current.manifest, policyNode),
        acl: selectExactNodeAcl(current.manifest, policyNode),
      };
    }),
  };
}

export function parseTreeSnapshot(value: unknown): TreeSnapshot {
  if (
    !isPlainObject(value) ||
    value.kind !== 'tree-snapshot' ||
    value.version !== 1 ||
    typeof value.rootId !== 'string' ||
    !validPin(value.template) ||
    !Array.isArray(value.nodes)
  ) {
    throw invalidSnapshot();
  }
  if (!Object.keys(value).every((key) =>
    ['kind', 'version', 'rootId', 'template', 'nodes'].includes(key),
  )) {
    throw invalidSnapshot();
  }
  const snapshot = value as unknown as TreeSnapshot;
  validateTreeSnapshot(snapshot);
  return snapshot;
}

/** Enforces envelope, graph, node, and section-block invariants. */
export function validateTreeSnapshot(snapshot: TreeSnapshot): void {
  if (
    snapshot.kind !== 'tree-snapshot' ||
    snapshot.version !== 1 ||
    typeof snapshot.rootId !== 'string' ||
    !validPin(snapshot.template) ||
    !Array.isArray(snapshot.nodes) ||
    snapshot.nodes.length === 0
  ) {
    throw invalidSnapshot();
  }

  const byId = new Map<string, SnapshotNode>();
  const contentDocumentIds = new Set<string>();
  const roots: SnapshotNode[] = [];
  for (const node of snapshot.nodes) {
    if (
      !isPlainObject(node) ||
      typeof node.id !== 'string' ||
      byId.has(node.id) ||
      !Object.keys(node).every((key) => [
        'id', 'parentId', 'position', 'kind', 'label', 'contentDocumentId',
        'content', 'placementKey', 'sectionTypeKey', 'blocks', 'authoring', 'acl',
      ].includes(key))
    ) {
      throw invalidSnapshot();
    }
    byId.set(node.id, node);
    if (
      node.kind !== 'section' ||
      typeof node.label !== 'string' ||
      node.label.length === 0 ||
      (node.contentDocumentId !== null && typeof node.contentDocumentId !== 'string') ||
      !validContentBond(node.content) ||
      (node.content.kind === 'document') !== (node.contentDocumentId !== null) ||
      (node.placementKey !== null && typeof node.placementKey !== 'string') ||
      typeof node.sectionTypeKey !== 'string' || node.sectionTypeKey === '' ||
      !validBlocks(node.blocks) ||
      !validAuthoring(node.authoring) ||
      !validAcl(node.acl)
    ) {
      throw invalidSnapshot();
    }
    if (node.contentDocumentId !== null) {
      if (contentDocumentIds.has(node.contentDocumentId)) throw invalidSnapshot();
      contentDocumentIds.add(node.contentDocumentId);
    }
    if (!Number.isSafeInteger(node.position) || node.position < 0 || node.position > 2147483647) {
      throw invalidSnapshot();
    }
    if (node.parentId === null) roots.push(node);
  }

  if (roots.length !== 1 || roots[0]!.id !== snapshot.rootId) throw invalidSnapshot();
  const positionsByParent = new Map<string | null, Set<number>>();
  for (const node of snapshot.nodes) {
    if (node.parentId !== null && !byId.has(node.parentId)) throw invalidSnapshot();
    const siblings = positionsByParent.get(node.parentId) ?? new Set<number>();
    if (siblings.has(node.position)) throw invalidSnapshot();
    siblings.add(node.position);
    positionsByParent.set(node.parentId, siblings);
  }

  for (const node of snapshot.nodes) {
    const seen = new Set<string>();
    let current: SnapshotNode | undefined = node;
    let depth = 1;
    while (current !== undefined && current.parentId !== null) {
      if (seen.has(current.id)) throw invalidSnapshot();
      seen.add(current.id);
      current = byId.get(current.parentId);
      depth += 1;
      if (depth > MAX_TREE_DEPTH) throw invalidSnapshot();
    }
    if (current === undefined || current.id !== snapshot.rootId) throw invalidSnapshot();
  }
}

/** Structural, block-content, policy, and whole-map capability differences. */
export function diffTreeSnapshots(from: TreeSnapshot, to: TreeSnapshot): TreeDiff {
  const fromById = new Map(from.nodes.map((node) => [node.id, node]));
  const toById = new Map(to.nodes.map((node) => [node.id, node]));
  const added: string[] = [];
  const moved: string[] = [];
  const renamed: string[] = [];
  const contentChanged: string[] = [];
  const policyChanged: string[] = [];
  const capabilitiesChanged: string[] = [];

  for (const node of to.nodes) {
    const previous = fromById.get(node.id);
    if (previous === undefined) {
      added.push(node.id);
      continue;
    }
    if (previous.parentId !== node.parentId || previous.position !== node.position) moved.push(node.id);
    if (previous.label !== node.label) renamed.push(node.id);
    if (
      previous.contentDocumentId !== node.contentDocumentId ||
      !isDeepStrictEqual(previous.content, node.content) ||
      !isDeepStrictEqual(previous.blocks, node.blocks)
    ) contentChanged.push(node.id);
    if (!isDeepStrictEqual(previous.authoring, node.authoring)) policyChanged.push(node.id);
    if (!isDeepStrictEqual(previous.acl, node.acl)) capabilitiesChanged.push(node.id);
  }
  const removed = from.nodes.filter((node) => !toById.has(node.id)).map((node) => node.id);
  return {
    added: added.sort(),
    removed: removed.sort(),
    moved: moved.sort(),
    renamed: renamed.sort(),
    contentChanged: contentChanged.sort(),
    templateChanged: !isDeepStrictEqual(from.template, to.template),
    policyChanged: policyChanged.sort(),
    capabilitiesChanged: capabilitiesChanged.sort(),
  };
}

/** Root-first pre-order traversal, siblings sorted by position then id. */
export function orderSnapshotNodes(snapshot: TreeSnapshot): SnapshotNode[] {
  const children = new Map<string | null, SnapshotNode[]>();
  for (const node of snapshot.nodes) {
    const siblings = children.get(node.parentId) ?? [];
    siblings.push(node);
    children.set(node.parentId, siblings);
  }
  for (const siblings of children.values()) {
    siblings.sort((left, right) => left.position - right.position || left.id.localeCompare(right.id));
  }
  const ordered: SnapshotNode[] = [];
  const root = snapshot.nodes.find((node) => node.id === snapshot.rootId);
  if (root === undefined) return ordered;
  const visit = (node: SnapshotNode): void => {
    ordered.push(node);
    for (const child of children.get(node.id) ?? []) visit(child);
  };
  visit(root);
  return ordered;
}
