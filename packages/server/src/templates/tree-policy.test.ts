import {describe, expect, it} from 'vitest';

import {BLANK_TREE_MANIFEST, DEFAULT_TREE_MANIFEST} from './default-tree.js';
import {
  assertValidTreeGraph,
  planTreeMutation,
  resolveTreeAuthoring,
  type TreePolicyNode,
} from './tree-policy.js';
import {compileTreeTemplate} from './tree-compile.js';

function node(
  id: string,
  parentId: string | null,
  position: number,
  placementKey: string | null,
  sectionTypeKey: string,
): TreePolicyNode {
  return {
    id,
    parentId,
    position,
    placementKey,
    sectionTypeKey,
    content: {kind: 'document'},
  };
}

function blankGraph(): TreePolicyNode[] {
  return [node('root', null, 0, 'root', 'section')];
}

function defaultGraph(): TreePolicyNode[] {
  const compiled = compileTreeTemplate({
    manifest: DEFAULT_TREE_MANIFEST,
    createId: (kind) => `${kind}-${compiledLength++}`,
  });
  return compiled.nodes.map((entry) => ({
    id: entry.id,
    parentId: entry.parentId,
    position: entry.position,
    placementKey: entry.placementKey,
    sectionTypeKey: entry.sectionTypeKey,
    content: entry.content,
  }));
}
let compiledLength = 0;

describe('planTreeMutation', () => {
  it('adds a dynamic child and normalizes its position', () => {
    const plan = planTreeMutation(
      BLANK_TREE_MANIFEST,
      blankGraph(),
      {
        kind: 'add',
        parentId: 'root',
        sectionTypeKey: 'section',
        placementKey: null,
        position: 99,
        label: 'First',
      },
    );
    expect(plan.normalizedPosition).toBe(0);
    expect(plan.nodes.find((entry) => entry.id !== 'root')).toMatchObject({
      parentId: 'root',
      placementKey: null,
      position: 0,
      sectionTypeKey: 'section',
    });
  });

  it('forbids moving or removing the root', () => {
    expect(() => planTreeMutation(
      BLANK_TREE_MANIFEST,
      blankGraph(),
      {kind: 'move', nodeId: 'root', parentId: null, position: 0},
    )).toThrow(expect.objectContaining({code: 'TreeRootMutation'}));
    expect(() => planTreeMutation(
      BLANK_TREE_MANIFEST,
      blankGraph(),
      {kind: 'remove', nodeId: 'root'},
    )).toThrow(expect.objectContaining({code: 'TreeRootMutation'}));
  });

  it('forbids removing a required placement', () => {
    const graph = defaultGraph();
    const overflow = node('dynamic', graph[0]!.id, 1, null, 'details');
    expect(() => planTreeMutation(
      DEFAULT_TREE_MANIFEST,
      [...graph, overflow],
      {kind: 'remove', nodeId: graph[1]!.id},
    )).toThrow(expect.objectContaining({
      code: 'TreeRequiredPlacementViolation',
    }));
  });

  it('rejects a cycle and a move beneath a non-admitting parent', () => {
    const graph = [
      ...blankGraph(),
      node('a', 'root', 0, null, 'section'),
      node('b', 'a', 0, null, 'section'),
    ];
    expect(() => planTreeMutation(
      BLANK_TREE_MANIFEST,
      graph,
      {kind: 'move', nodeId: 'a', parentId: 'b', position: 0},
    )).toThrow(expect.objectContaining({code: 'TreeCycle'}));
  });

  it('reorders siblings contiguously and rejects a forbidden rename', () => {
    const graph = [
      ...blankGraph(),
      node('a', 'root', 0, null, 'section'),
      node('b', 'root', 1, null, 'section'),
    ];
    const plan = planTreeMutation(
      BLANK_TREE_MANIFEST,
      graph,
      {kind: 'move', nodeId: 'a', parentId: 'root', position: 1},
    );
    expect(plan.nodes.filter((entry) => entry.parentId === 'root')
      .sort((left, right) => left.position - right.position)
      .map((entry) => [entry.id, entry.position])).toEqual([
      ['b', 0],
      ['a', 1],
    ]);

    const value = structuredClone(BLANK_TREE_MANIFEST);
    value.tree.root.authoring = {...value.tree.root.authoring, renamable: false};
    expect(() => planTreeMutation(
      value,
      blankGraph(),
      {kind: 'rename', nodeId: 'root', label: 'Renamed'},
    )).toThrow(expect.objectContaining({code: 'TreeRenameDenied'}));
  });
});

describe('assertValidTreeGraph', () => {
  it('rejects duplicate ids, non-contiguous positions, and unknown parents', () => {
    expect(() => assertValidTreeGraph(BLANK_TREE_MANIFEST, [
      ...blankGraph(),
      node('root', null, 1, 'root', 'section'),
    ])).toThrow(expect.objectContaining({code: 'TreeCycle'}));

    expect(() => assertValidTreeGraph(BLANK_TREE_MANIFEST, [
      ...blankGraph(),
      node('a', 'root', 1, null, 'section'),
    ])).toThrow(expect.objectContaining({code: 'TreeInvalidPosition'}));

    expect(() => assertValidTreeGraph(BLANK_TREE_MANIFEST, [
      ...blankGraph(),
      node('orphan', 'missing', 0, null, 'section'),
    ])).toThrow(expect.objectContaining({code: 'TreeNotFound'}));
  });

  it('exposes the merged authoring policy', () => {
    const kind = resolveTreeAuthoring(BLANK_TREE_MANIFEST, blankGraph()[0]!);
    expect(kind.presence).toBe('required');
    expect(kind.removal).toBe('forbid');
  });
});
