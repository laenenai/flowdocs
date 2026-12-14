import { describe, expect, it } from 'vitest';

import type { TreeAuthoringHint, TreeNode } from '../api/trees';
import {
  computeDropDestination,
  isDraggableNode,
  type DropKind,
} from './dragDropTarget';

function actions(overrides: Partial<TreeAuthoringHint['actions']> = {}): TreeAuthoringHint['actions'] {
  return {
    addChild: false, rename: false, reorder: false, reparent: false,
    remove: false, removeReason: null, ...overrides,
  };
}

function node(
  id: string,
  parentId: string | null,
  position: number,
  overrides: Partial<TreeNode> = {},
): TreeNode {
  return {
    id, parentId, position, label: id, kind: 'section',
    contentDocumentId: `content-${id}`, sectionTypeKey: 'section', ...overrides,
  };
}

const movable = (reorder: boolean, reparent: boolean): Pick<TreeNode, 'authoring'> => ({
  authoring: {
    presence: 'optional', removal: 'subtree',
    addChildren: { mode: 'none', sectionTypeKeys: [] }, minChildren: 0, maxChildren: null,
    renamable: false, movable: { reorder, reparent },
    addOptions: [], actions: actions({ reorder, reparent }),
  },
});

// root
//   a (0) -> a1 (0)
//   b (1) -> b1 (0)
//   c (2)
const NODES: TreeNode[] = [
  node('root', null, 0),
  node('a', 'root', 0, movable(true, true)),
  node('a1', 'a', 0, movable(true, true)),
  node('b', 'root', 1),
  node('b1', 'b', 0, movable(true, true)),
  node('c', 'root', 2, movable(true, true)),
];

function destination(draggedId: string, targetId: string, kind: DropKind) {
  return computeDropDestination({ nodes: NODES, rootId: 'root', draggedId, targetId, kind });
}

describe('isDraggableNode', () => {
  it('requires a non-root parent and a move action', () => {
    expect(isDraggableNode(NODES[1]!)).toBe(true);
    expect(isDraggableNode(NODES[0]!)).toBe(false); // root
    expect(isDraggableNode(NODES[3]!)).toBe(false); // no authoring
  });
});

describe('computeDropDestination', () => {
  it('inserts before and after a sibling using the post-removal index', () => {
    expect(destination('a', 'b', 'before')).toEqual({ parentId: 'root', position: 0 });
    expect(destination('a', 'b', 'after')).toEqual({ parentId: 'root', position: 1 });
    // Moving c above a: after removing c, [a, b], so a is index 0.
    expect(destination('c', 'a', 'before')).toEqual({ parentId: 'root', position: 0 });
    // Moving a below c: after removing a, [b, c], so after c is index 2.
    expect(destination('a', 'c', 'after')).toEqual({ parentId: 'root', position: 2 });
  });

  it('nests as the last child, excluding the dragged node from the count', () => {
    expect(destination('a', 'b', 'nest')).toEqual({ parentId: 'b', position: 1 });
    expect(destination('b1', 'c', 'nest')).toEqual({ parentId: 'c', position: 0 });
    // Already a child: appending is a same-parent reorder to the last slot.
    expect(destination('a', 'root', 'nest')).toEqual({ parentId: 'root', position: 2 });
  });

  it('rejects self and descendant targets', () => {
    expect(destination('a', 'a', 'nest')).toBeNull();
    expect(destination('a', 'a1', 'before')).toBeNull();
    expect(destination('a', 'a1', 'nest')).toBeNull();
  });

  it('cannot place a node before or after the root', () => {
    expect(destination('a', 'root', 'before')).toBeNull();
    expect(destination('a', 'root', 'after')).toBeNull();
  });

  it('requires reorder for a same-parent move and reparent for a cross-parent move', () => {
    const reorderOnly = node('r', 'root', 0, movable(true, false));
    const nodes = [NODES[0]!, NODES[1]!, NODES[2]!, reorderOnly, NODES[3]!];
    const input = (kind: DropKind, targetId: string) =>
      computeDropDestination({ nodes, rootId: 'root', draggedId: 'r', targetId, kind });
    expect(input('before', 'a')).not.toBeNull(); // same parent -> reorder
    expect(input('nest', 'b')).toBeNull(); // cross parent -> reparent required
    expect(input('before', 'a1')).toBeNull(); // cross parent -> reparent required
  });

  it('returns null for unknown nodes', () => {
    expect(destination('missing', 'a', 'before')).toBeNull();
    expect(destination('a', 'missing', 'before')).toBeNull();
  });
});
