/**
 * Immutable tree-snapshot model.
 *
 * A snapshot is a content-free, fully validated copy of the tree structure at
 * one version. It is the unit stored for history and the input to restore and
 * diff operations, so validation is strict: a stored snapshot that cannot be
 * replayed exactly is treated as corrupt rather than silently repaired.
 */

import type {TreeContentBond} from '../templates/tree-compile.js';
import {HttpError} from '../types.js';
import type {NodeAcl, TreeNodeRow} from './types.js';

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

export type TreeSnapshotState = {
  schema: 1;
  rootId: string;
  nodes: SnapshotNode[];
};

export type TreeDiff = {
  added: string[];
  removed: string[];
  moved: string[];
  renamed: string[];
};

const MAX_TREE_DEPTH = 16;

function invalidSnapshot(): HttpError {
  return new HttpError(409, 'The recorded tree snapshot is invalid', 'TreeSnapshotInvalid');
}

function validContentBondForPointer(
  contentDocumentId: string | null,
  content: TreeContentBond | null | undefined,
): boolean {
  if (contentDocumentId === null) {
    if (!isPlainObject(content) || content.kind !== 'host') return false;
    if (typeof content.hostType !== 'string' || content.hostType.trim() === '') return false;
    if (!isPlainObject(content.hostConfig)) return false;
    const expectations = content.hostRoleExpectations;
    if (expectations === undefined) return true;
    if (!isPlainObject(expectations)) return false;
    return (['read', 'edit'] as const).every((key) => {
      const roles = expectations[key];
      return roles === undefined || (
        Array.isArray(roles) && roles.every((role) => typeof role === 'string' && role !== '')
      );
    });
  }
  if (content === null || content === undefined) return true; // legacy schema-1 row
  if (!isPlainObject(content) || content.kind !== 'document' || !('template' in content)) {
    return false;
  }
  if (content.template === null) return true;
  return isPlainObject(content.template) &&
    typeof content.template.id === 'string' && content.template.id !== '' &&
    typeof content.template.version === 'string' && content.template.version !== '' &&
    typeof content.template.manifestHash === 'string' && content.template.manifestHash !== '';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Copies the stored rows into the serializable snapshot shape. */
export function buildTreeSnapshot(rows: readonly TreeNodeRow[]): TreeSnapshotState {
  const root = rows.find((row) => row.parentId === null);
  if (root === undefined) {
    throw new Error('Tree has no root');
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

/**
 * Parses an untrusted stored value. Only the envelope is shape-checked here;
 * the structural invariants live in {@link validateTreeSnapshot}.
 */
export function parseTreeSnapshot(value: unknown): TreeSnapshotState {
  if (!isPlainObject(value)) {
    throw invalidSnapshot();
  }
  if (value.schema !== 1) {
    throw invalidSnapshot();
  }
  if (typeof value.rootId !== 'string') {
    throw invalidSnapshot();
  }
  if (!Array.isArray(value.nodes)) {
    throw invalidSnapshot();
  }

  const snapshot = value as TreeSnapshotState;
  validateTreeSnapshot(snapshot);
  return snapshot;
}

/**
 * Enforces the replay invariants of a snapshot: one root, a connected acyclic
 * tree below it, bounded depth, and unambiguous sibling order.
 */
export function validateTreeSnapshot(snapshot: TreeSnapshotState): void {
  if (snapshot.schema !== 1 || typeof snapshot.rootId !== 'string') {
    throw invalidSnapshot();
  }
  if (!Array.isArray(snapshot.nodes)) {
    throw invalidSnapshot();
  }

  const nodes = snapshot.nodes;
  if (nodes.length === 0) {
    throw invalidSnapshot();
  }

  const byId = new Map<string, SnapshotNode>();
  const contentDocumentIds = new Set<string>();
  const roots: SnapshotNode[] = [];

  for (const node of nodes) {
    if (!isPlainObject(node)) {
      throw invalidSnapshot();
    }
    if (typeof node.id !== 'string' || byId.has(node.id)) {
      throw invalidSnapshot();
    }
    byId.set(node.id, node);

    if (node.kind !== 'section') {
      throw invalidSnapshot();
    }
    if (typeof node.label !== 'string' || node.label.length === 0) {
      throw invalidSnapshot();
    }
    if (node.contentDocumentId !== null && typeof node.contentDocumentId !== 'string') {
      throw invalidSnapshot();
    }
    if (!validContentBondForPointer(node.contentDocumentId, node.content)) {
      throw invalidSnapshot();
    }
    if (node.contentDocumentId !== null) {
      if (contentDocumentIds.has(node.contentDocumentId)) throw invalidSnapshot();
      contentDocumentIds.add(node.contentDocumentId);
    }

    if (!isPlainObject(node.acl)) {
      throw invalidSnapshot();
    }
    if (
      !Number.isSafeInteger(node.position) ||
      node.position < 0 ||
      node.position > 2147483647
    ) {
      throw invalidSnapshot();
    }
    if (node.parentId === null) {
      roots.push(node);
    }
  }

  if (roots.length !== 1) {
    throw invalidSnapshot();
  }
  const root = roots[0]!;
  if (root.id !== snapshot.rootId) {
    throw invalidSnapshot();
  }

  const positionsByParent = new Map<string | null, Set<number>>();
  for (const node of nodes) {
    if (node.parentId !== null) {
      if (typeof node.parentId !== 'string' || !byId.has(node.parentId)) {
        throw invalidSnapshot();
      }
    }

    const siblings = positionsByParent.get(node.parentId) ?? new Set<number>();
    if (siblings.has(node.position)) {
      throw invalidSnapshot();
    }
    siblings.add(node.position);
    positionsByParent.set(node.parentId, siblings);
  }

  for (const node of nodes) {
    const seen = new Set<string>();
    let current: SnapshotNode | undefined = node;
    let depth = 1;

    while (current !== undefined && current.parentId !== null) {
      if (seen.has(current.id)) {
        throw invalidSnapshot();
      }
      seen.add(current.id);
      current = byId.get(current.parentId);
      depth += 1;
      if (depth > MAX_TREE_DEPTH) {
        throw invalidSnapshot();
      }
    }

    if (current === undefined || current.id !== root.id) {
      throw invalidSnapshot();
    }
  }
}

/**
 * Structural difference from the current state to a target state. A node that
 * both moved and was renamed appears in both lists.
 */
export function diffTreeSnapshots(from: TreeSnapshotState, to: TreeSnapshotState): TreeDiff {
  const fromById = new Map(from.nodes.map((node) => [node.id, node]));
  const toById = new Map(to.nodes.map((node) => [node.id, node]));

  const added: string[] = [];
  const moved: string[] = [];
  const renamed: string[] = [];

  for (const node of to.nodes) {
    const previous = fromById.get(node.id);
    if (previous === undefined) {
      added.push(node.id);
      continue;
    }
    if (previous.parentId !== node.parentId || previous.position !== node.position) {
      moved.push(node.id);
    }
    if (previous.label !== node.label) {
      renamed.push(node.id);
    }
  }

  const removed = from.nodes
    .filter((node) => !toById.has(node.id))
    .map((node) => node.id);

  return {
    added: added.sort(),
    removed: removed.sort(),
    moved: moved.sort(),
    renamed: renamed.sort(),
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
    siblings.sort((left, right) => {
      if (left.position !== right.position) {
        return left.position - right.position;
      }
      return left.id.localeCompare(right.id);
    });
  }

  const ordered: SnapshotNode[] = [];
  const root = snapshot.nodes.find((node) => node.id === snapshot.rootId);
  if (root === undefined) {
    return ordered;
  }

  const visit = (node: SnapshotNode): void => {
    ordered.push(node);
    for (const child of children.get(node.id) ?? []) {
      visit(child);
    }
  };
  visit(root);

  return ordered;
}
