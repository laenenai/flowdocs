/**
 * Immutable tree-snapshot model.
 *
 * Schema 1 remains readable audit data. Schema 2 adds current-pin provenance,
 * complete content bonds, and the policy/capability maps effective at write
 * time. Neither schema is consulted as a second authorization authority.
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
import {TREE_CAPABILITIES, type NodeAcl, type TreeNodeRow} from './types.js';

export type SnapshotNode = {
  id: string;
  parentId: string | null;
  position: number;
  kind: 'section';
  label: string;
  contentDocumentId: string | null;
  content?: TreeContentBond | null;
  placementKey?: string | null;
  sectionTypeKey?: string | null;
  acl: NodeAcl;
};

export type LegacyTreeSnapshotV1 = {
  schema: 1;
  rootId: string;
  nodes: SnapshotNode[];
};

export type TreeSnapshotSource =
  | 'mutation'
  | 'backfill'
  | 'restore'
  | 'instantiate'
  | 'migration';

export type TemplatedTreeSnapshotV2Node = Omit<SnapshotNode, 'contentDocumentId'> & {
  contentDocumentId: string | null;
  content: TreeContentBond;
  placementKey: string | null;
  sectionTypeKey: string;
  authoring: TreeAuthoringPolicy;
  acl: NodeAcl;
};

export type TemplatedTreeSnapshotV2 = {
  schema: 2;
  source: TreeSnapshotSource;
  template: TreeTemplatePin;
  policySource: 'pinned-template';
  rootId: string;
  nodes: TemplatedTreeSnapshotV2Node[];
};

export type TreeSnapshotState = LegacyTreeSnapshotV1 | TemplatedTreeSnapshotV2;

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
const SNAPSHOT_SOURCES = new Set<TreeSnapshotSource>([
  'mutation', 'backfill', 'restore', 'instantiate', 'migration',
]);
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

function validContentBondForPointer(
  contentDocumentId: string | null,
  content: TreeContentBond | null | undefined,
  schema: 1 | 2,
): boolean {
  if (contentDocumentId === null) {
    if (!isPlainObject(content) || content.kind !== 'host') return false;
    if (!Object.keys(content).every((key) => ['kind', 'hostType', 'hostConfig', 'hostRoleExpectations'].includes(key))) return false;
    if (typeof content.hostType !== 'string' || content.hostType.trim() === '') return false;
    if (!isPlainObject(content.hostConfig)) return false;
    const expectations = content.hostRoleExpectations;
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
  if (schema === 1 && (content === null || content === undefined)) return true;
  if (!isPlainObject(content) || content.kind !== 'document' || !('template' in content)) {
    return false;
  }
  if (!Object.keys(content).every((key) => key === 'kind' || key === 'template')) return false;
  if (content.template === null) return true;
  return validPin(content.template);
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

/** Copies rows into legacy storage, or into a complete schema-2 audit record. */
export function buildTreeSnapshot(
  rows: readonly TreeNodeRow[],
  current?: {
    source: TreeSnapshotSource;
    template: TreeTemplatePin;
    manifest: TreeTemplateManifest;
  },
): TreeSnapshotState {
  const root = rows.find((row) => row.parentId === null);
  if (root === undefined) throw new Error('Tree has no root');

  if (current !== undefined) {
    return {
      schema: 2,
      source: current.source,
      template: {...current.template},
      policySource: 'pinned-template',
      rootId: root.id,
      nodes: rows.map((row) => {
        if (
          row.content === null || row.content === undefined ||
          row.sectionTypeKey === null || row.sectionTypeKey === undefined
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
          authoring: resolveTreeAuthoring(current.manifest, policyNode),
          acl: selectExactNodeAcl(current.manifest, policyNode),
        };
      }),
    };
  }

  return {
    schema: 1,
    rootId: root.id,
    nodes: rows.map((row) => ({
      id: row.id,
      parentId: row.parentId,
      position: row.position,
      kind: row.kind,
      label: row.label,
      contentDocumentId: row.contentDocumentId,
      ...(row.content === null || row.content === undefined
        ? {}
        : {
            content: row.content,
            placementKey: row.placementKey ?? null,
            sectionTypeKey: row.sectionTypeKey ?? null,
          }),
      acl: row.acl,
    })),
  };
}

/** Strictly parses one of the two supported persisted snapshot schemas. */
export function parseTreeSnapshot(value: unknown): TreeSnapshotState {
  if (!isPlainObject(value) || (value.schema !== 1 && value.schema !== 2)) {
    throw invalidSnapshot();
  }
  if (typeof value.rootId !== 'string' || !Array.isArray(value.nodes)) {
    throw invalidSnapshot();
  }
  if (value.schema === 2) {
    if (
      typeof value.source !== 'string' || !SNAPSHOT_SOURCES.has(value.source as TreeSnapshotSource) ||
      !validPin(value.template) || value.policySource !== 'pinned-template'
    ) {
      throw invalidSnapshot();
    }
  }
  const snapshot = value as unknown as TreeSnapshotState;
  validateTreeSnapshot(snapshot);
  return snapshot;
}

/** Enforces envelope, provenance, graph, and null-skipping uniqueness invariants. */
export function validateTreeSnapshot(snapshot: TreeSnapshotState): void {
  if ((snapshot.schema !== 1 && snapshot.schema !== 2) || typeof snapshot.rootId !== 'string') {
    throw invalidSnapshot();
  }
  if (!Array.isArray(snapshot.nodes)) throw invalidSnapshot();
  if (snapshot.schema === 2 && (
    !SNAPSHOT_SOURCES.has(snapshot.source) || !validPin(snapshot.template) ||
    snapshot.policySource !== 'pinned-template' ||
    !Object.keys(snapshot).every((key) => [
      'schema', 'source', 'template', 'policySource', 'rootId', 'nodes',
    ].includes(key))
  )) throw invalidSnapshot();

  const nodes = snapshot.nodes;
  if (nodes.length === 0) throw invalidSnapshot();

  const byId = new Map<string, SnapshotNode>();
  const contentDocumentIds = new Set<string>();
  const roots: SnapshotNode[] = [];
  for (const node of nodes) {
    if (!isPlainObject(node) || typeof node.id !== 'string' || byId.has(node.id)) {
      throw invalidSnapshot();
    }
    byId.set(node.id, node);
    if (node.kind !== 'section' || typeof node.label !== 'string' || node.label.length === 0) {
      throw invalidSnapshot();
    }
    if (node.contentDocumentId !== null && typeof node.contentDocumentId !== 'string') {
      throw invalidSnapshot();
    }
    if (!validContentBondForPointer(node.contentDocumentId, node.content, snapshot.schema)) {
      throw invalidSnapshot();
    }
    if (node.contentDocumentId !== null) {
      if (contentDocumentIds.has(node.contentDocumentId)) throw invalidSnapshot();
      contentDocumentIds.add(node.contentDocumentId);
    }
    if (!validAcl(node.acl)) throw invalidSnapshot();
    if (snapshot.schema === 2) {
      const current = node as TemplatedTreeSnapshotV2Node;
      if (!Object.keys(current).every((key) => [
        'id', 'parentId', 'position', 'kind', 'label', 'contentDocumentId',
        'content', 'placementKey', 'sectionTypeKey', 'authoring', 'acl',
      ].includes(key))) throw invalidSnapshot();
      if (
        current.content === null || current.content === undefined ||
        (current.placementKey !== null && typeof current.placementKey !== 'string') ||
        typeof current.sectionTypeKey !== 'string' || current.sectionTypeKey === '' ||
        !validAuthoring(current.authoring)
      ) throw invalidSnapshot();
    }
    if (!Number.isSafeInteger(node.position) || node.position < 0 || node.position > 2147483647) {
      throw invalidSnapshot();
    }
    if (node.parentId === null) roots.push(node);
  }

  if (roots.length !== 1 || roots[0]!.id !== snapshot.rootId) throw invalidSnapshot();
  const positionsByParent = new Map<string | null, Set<number>>();
  for (const node of nodes) {
    if (node.parentId !== null && (typeof node.parentId !== 'string' || !byId.has(node.parentId))) {
      throw invalidSnapshot();
    }
    const siblings = positionsByParent.get(node.parentId) ?? new Set<number>();
    if (siblings.has(node.position)) throw invalidSnapshot();
    siblings.add(node.position);
    positionsByParent.set(node.parentId, siblings);
  }

  for (const node of nodes) {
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

/** Structural, content-provenance, policy, and whole-map capability differences. */
export function diffTreeSnapshots(from: TreeSnapshotState, to: TreeSnapshotState): TreeDiff {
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
      !isDeepStrictEqual(previous.content, node.content)
    ) contentChanged.push(node.id);
    if (from.schema === 2 && to.schema === 2) {
      const before = previous as TemplatedTreeSnapshotV2Node;
      const after = node as TemplatedTreeSnapshotV2Node;
      if (!isDeepStrictEqual(before.authoring, after.authoring)) policyChanged.push(node.id);
      if (!isDeepStrictEqual(before.acl, after.acl)) capabilitiesChanged.push(node.id);
    }
  }
  const removed = from.nodes.filter((node) => !toById.has(node.id)).map((node) => node.id);
  return {
    added: added.sort(),
    removed: removed.sort(),
    moved: moved.sort(),
    renamed: renamed.sort(),
    contentChanged: contentChanged.sort(),
    templateChanged: from.schema !== to.schema || (
      from.schema === 2 && to.schema === 2 && !isDeepStrictEqual(from.template, to.template)
    ),
    policyChanged: policyChanged.sort(),
    capabilitiesChanged: capabilitiesChanged.sort(),
  };
}

/** Root-first pre-order traversal, siblings sorted by position then id. */
export function orderSnapshotNodes(snapshot: TreeSnapshotState): SnapshotNode[] {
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
