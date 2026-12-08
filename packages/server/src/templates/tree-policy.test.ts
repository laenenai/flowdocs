import {describe, expect, it} from 'vitest';

import type {CompiledTreeNode} from './tree-compile.js';
import {
  parseTreeTemplateManifest,
  type TreeAuthoringPolicy,
  type TreePlacement,
  type TreeTemplateManifest,
} from './tree-manifest.js';
import {
  assertValidTreeGraph,
  getTreeAuthoringHint,
  resolveTreeAuthoring,
  validateTreeMutation,
  type TreePolicyNode,
} from './tree-policy.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const FULL_MOVING = {reorder: true, reparent: true};

function rootPolicy(override: Partial<TreeAuthoringPolicy> = {}): TreeAuthoringPolicy {
  return {
    presence: 'required', removal: 'forbid', addChildren: 'any',
    minChildren: 0, maxChildren: null, renamable: true,
    movable: {reorder: false, reparent: false}, ...override,
  };
}

function fixture(): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    schema: 3, kind: 'tree', id: 'test/policy', version: '1.0.0',
    defaultLocale: 'en', label: 'Policy fixture',
    acl: {owner: {label: 'Owner', capabilities: [...OWNER]}},
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'any',
      minChildren: 0, maxChildren: null, renamable: true, movable: FULL_MOVING,
    },
    sectionTypes: {
      document: {label: 'Document', content: {kind: 'document'}},
      note: {label: {en: 'Note'}, content: {kind: 'document'}},
    },
    tree: {root: {
      key: 'root', type: 'document', label: 'Root', authoring: rootPolicy(),
      children: [
        {key: 'required', type: 'document', label: 'Required', authoring: {presence: 'required'}, children: []},
        {key: 'optional', type: 'note', label: 'Optional', authoring: {presence: 'optional', initial: 'omitted'}, children: []},
        {key: 'protected', type: 'note', label: 'Protected', authoring: {presence: 'optional', initial: 'included', removal: 'forbid', renamable: false}, children: []},
        {key: 'folder', type: 'document', label: 'Folder', authoring: {presence: 'optional', initial: 'omitted', removal: 'promote'}, children: []},
      ],
    }},
  });
}

function node(
  id: string,
  parentId: string | null,
  position: number,
  sectionTypeKey = 'document',
  placementKey: string | null = null,
): TreePolicyNode {
  return {
    id, parentId, position, sectionTypeKey, placementKey,
    content: {kind: 'document', template: null},
  } satisfies Pick<CompiledTreeNode, 'id' | 'parentId' | 'position' | 'placementKey' | 'sectionTypeKey' | 'content'>;
}

function graph(manifest = fixture()): TreePolicyNode[] {
  return [
    node('root', null, 0, manifest.tree.root.type, 'root'),
    node('required', 'root', 0, 'document', 'required'),
    node('protected', 'root', 1, 'note', 'protected'),
  ];
}

function rejection(command: Parameters<typeof validateTreeMutation>[2], manifest = fixture(), nodes = graph(manifest)) {
  try {
    validateTreeMutation(manifest, nodes, command);
  } catch (error) {
    return error as {status?: number; code?: string; details?: unknown};
  }
  throw new Error('Expected command rejection');
}

function placement(key: string, overrides: Partial<TreePlacement> = {}): TreePlacement {
  return {
    key, type: 'document', label: key,
    authoring: {presence: 'optional', initial: 'omitted'}, children: [], ...overrides,
  };
}

describe('effective tree authoring policy and hints', () => {
  it('applies manifest, type, then placement precedence and immutable root rules', () => {
    const manifest = fixture();
    manifest.sectionTypes.document!.authoring = {renamable: false, maxChildren: 3};
    manifest.tree.root.children![0]!.authoring = {presence: 'required', renamable: true};

    expect(resolveTreeAuthoring(manifest, graph(manifest)[0]!)).toMatchObject({
      presence: 'required', removal: 'forbid', renamable: true,
      movable: {reorder: false, reparent: false}, maxChildren: null,
    });
    expect(resolveTreeAuthoring(manifest, graph(manifest)[1]!)).toMatchObject({
      presence: 'required', renamable: true, removal: 'subtree', maxChildren: 3,
    });
    expect(resolveTreeAuthoring(manifest, graph(manifest)[2]!)).toMatchObject({
      presence: 'optional', removal: 'forbid', renamable: false,
    });
  });

  it('normalizes admission separately from narrower new-add options', () => {
    const manifest = fixture();
    const hint = getTreeAuthoringHint(manifest, graph(manifest), 'root');

    expect(hint.addChildren).toEqual({
      mode: 'any', sectionTypeKeys: ['document', 'note'],
    });
    expect(hint.addOptions).toEqual(expect.arrayContaining([
      {sectionTypeKey: 'document', placementKey: null, label: 'Document'},
      {sectionTypeKey: 'note', placementKey: null, label: {en: 'Note'}},
      {sectionTypeKey: 'note', placementKey: 'optional', label: 'Optional'},
      {sectionTypeKey: 'document', placementKey: 'folder', label: 'Folder'},
    ]));
    expect(hint.addOptions.some((option) => option.placementKey === 'required')).toBe(false);
    expect(hint.addOptions.some((option) => option.placementKey === 'protected')).toBe(false);
    expect(hint.actions).toMatchObject({addChild: true, rename: true, reorder: false, reparent: false});
  });

  it('omits add options that would exceed depth or duplicate a static descendant', () => {
    const manifest = fixture();
    manifest.tree.root.children!.find((entry) => entry.key === 'folder')!.children = [
      placement('nested', {authoring: {presence: 'optional', initial: 'included'}}),
    ];
    const deep = [
      node('root', null, 0, 'document', 'root'),
      node('required', 'root', 0, 'document', 'required'),
      node('protected', 'root', 1, 'note', 'protected'),
      node('deep', 'required', 0, 'document', null),
    ];
    let parent = 'deep';
    for (let depth = 4; depth <= 16; depth += 1) {
      deep.push(node(`deep-${depth}`, parent, 0, 'document', null));
      parent = `deep-${depth}`;
    }
    expect(getTreeAuthoringHint(manifest, deep, 'deep-16').addOptions).toEqual([]);

    const occupied = [
      node('root', null, 0, 'document', 'root'),
      node('required', 'root', 0, 'document', 'required'),
      node('protected', 'root', 1, 'note', 'protected'),
      node('nested', 'root', 2, 'document', 'nested'),
    ];
    expect(getTreeAuthoringHint(manifest, occupied, 'root').addOptions.some((option) => option.placementKey === 'folder')).toBe(false);
  });

  it('removes add options at the direct-child maximum without hiding existing-child admission', () => {
    const manifest = fixture();
    manifest.tree.root.authoring = rootPolicy({maxChildren: 2});
    const hint = getTreeAuthoringHint(manifest, graph(manifest), 'root');
    expect(hint.addChildren.mode).toBe('any');
    expect(hint.addOptions).toEqual([]);
    expect(hint.actions.addChild).toBe(false);
  });
});

describe('add and rename command policy', () => {
  it('allows an optional type and clamps a high insertion position', () => {
    expect(validateTreeMutation(fixture(), graph(), {
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null,
      position: 99, label: 'Custom',
    })).toEqual({normalizedPosition: 2});
  });

  it('allows an absent optional static placement but rejects required and present placements', () => {
    expect(validateTreeMutation(fixture(), graph(), {
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: 'optional', position: 2,
    })).toEqual({normalizedPosition: 2});
    for (const placementKey of ['required', 'protected']) {
      expect(rejection({
        kind: 'add', parentId: 'root',
        sectionTypeKey: placementKey === 'required' ? 'document' : 'note',
        placementKey, position: 2,
      })).toMatchObject({status: 409, code: 'TreePlacementConflict'});
    }
  });

  it.each([
    [{kind: 'add', parentId: 'root', sectionTypeKey: 'missing', placementKey: null, position: 0}, 'TreeTemplateReferenceInvalid'],
    [{kind: 'add', parentId: 'root', sectionTypeKey: 'document', placementKey: 'optional', position: 0}, 'TreeTemplateReferenceInvalid'],
    [{kind: 'add', parentId: 'missing', sectionTypeKey: 'note', placementKey: null, position: 0}, 'TreeNotFound'],
    [{kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null, position: -1}, 'TreeInvalidPosition'],
    [{kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null, position: 0.5}, 'TreeInvalidPosition'],
  ] as const)('returns the exact add reference/position error %#', (command, code) => {
    expect(rejection(command)).toMatchObject({code});
  });

  it('distinguishes add-disabled from parent child-type denial', () => {
    const disabled = fixture();
    disabled.tree.root.authoring = rootPolicy({addChildren: 'none'});
    expect(rejection({
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null, position: 2,
    }, disabled, graph(disabled))).toMatchObject({status: 409, code: 'TreeAddDenied'});

    const narrow = fixture();
    narrow.tree.root.authoring = rootPolicy({addChildren: ['document']});
    expect(rejection({
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null, position: 2,
    }, narrow, graph(narrow))).toMatchObject({status: 409, code: 'TreeChildTypeDenied'});
  });

  it('allows custom labels only when the effective policy is renamable', () => {
    expect(validateTreeMutation(fixture(), graph(), {
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: 'optional', position: 2,
    })).toEqual({normalizedPosition: 2});
    const manifest = fixture();
    manifest.tree.root.children!.find((entry) => entry.key === 'optional')!.authoring!.renamable = false;
    expect(rejection({
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: 'optional', position: 2, label: 'Forge',
    }, manifest, graph(manifest))).toMatchObject({status: 409, code: 'TreeRenameDenied'});
    expect(rejection({
      kind: 'rename', nodeId: 'protected', label: 'Forge',
    })).toMatchObject({status: 409, code: 'TreeRenameDenied'});
    expect(validateTreeMutation(fixture(), graph(), {
      kind: 'rename', nodeId: 'root', label: 'Root renamed',
    })).toEqual({});
  });

  it('enforces target bounds and the 128-live-node budget', () => {
    const bounded = fixture();
    bounded.tree.root.authoring = rootPolicy({maxChildren: 2});
    expect(rejection({
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null, position: 2,
    }, bounded, graph(bounded))).toMatchObject({status: 409, code: 'TreeChildBoundsViolation'});

    const nodes = graph();
    for (let index = nodes.length; index < 128; index += 1) nodes.push(node(`n${index}`, 'root', index - 1, 'note'));
    expect(rejection({
      kind: 'add', parentId: 'root', sectionTypeKey: 'note', placementKey: null, position: 126,
    }, fixture(), nodes)).toMatchObject({status: 409, code: 'TreeChildBoundsViolation', details: {limit: 128}});
  });
});

describe('move command policy', () => {
  it('requires only reorder for same-parent moves, even when admission is none', () => {
    const manifest = fixture();
    manifest.tree.root.authoring = rootPolicy({addChildren: 'none'});
    manifest.tree.root.children![0]!.authoring = {presence: 'required', movable: {reorder: true, reparent: false}};
    expect(validateTreeMutation(manifest, graph(manifest), {
      kind: 'move', nodeId: 'required', parentId: 'root', position: 1,
    })).toEqual({normalizedPosition: 1});
  });

  it('allows an existing required static node to reparent without an add option', () => {
    const manifest = fixture();
    const nodes = [...graph(), node('folder', 'root', 2, 'document', 'folder')];
    expect(validateTreeMutation(manifest, nodes, {
      kind: 'move', nodeId: 'required', parentId: 'folder', position: 0,
    })).toEqual({normalizedPosition: 0});
  });

  it('enforces reparent flags, target admission, counts, cycles, and malformed positions', () => {
    const manifest = fixture();
    const nodes = [...graph(), node('folder', 'root', 2, 'document', 'folder')];
    manifest.tree.root.children!.find((entry) => entry.key === 'folder')!.authoring = {
      presence: 'optional', initial: 'omitted', removal: 'promote', addChildren: ['note'],
    };
    expect(rejection({kind: 'move', nodeId: 'required', parentId: 'folder', position: 0}, manifest, nodes))
      .toMatchObject({status: 409, code: 'TreeChildTypeDenied'});

    manifest.tree.root.children![0]!.authoring = {presence: 'required', movable: {reorder: true, reparent: false}};
    expect(rejection({kind: 'move', nodeId: 'required', parentId: 'folder', position: 0}, manifest, nodes))
      .toMatchObject({status: 409, code: 'TreeMoveDenied'});
    expect(rejection({kind: 'move', nodeId: 'root', parentId: 'folder', position: 0}))
      .toMatchObject({status: 409, code: 'TreeRootMutation'});
    expect(rejection({kind: 'move', nodeId: 'required', parentId: 'required', position: 0}))
      .toMatchObject({status: 422, code: 'TreeCycle'});
    expect(rejection({kind: 'move', nodeId: 'required', parentId: 'root', position: Number.NaN}))
      .toMatchObject({status: 422, code: 'TreeInvalidPosition'});
  });

  it('rejects a move exceeding depth 16 and source/target child bounds', () => {
    const manifest = fixture();
    const nodes = [node('root', null, 0, 'document', 'root')];
    let parent = 'root';
    for (let depth = 2; depth <= 16; depth += 1) {
      nodes.push(node(`d${depth}`, parent, 0, 'note'));
      parent = `d${depth}`;
    }
    nodes.push(node('required', 'root', 1, 'document', 'required'));
    expect(rejection({kind: 'move', nodeId: 'required', parentId: 'd16', position: 0}, manifest, nodes))
      .toMatchObject({status: 422, code: 'TreeDepth'});

    const bounded = fixture();
    bounded.tree.root.authoring = rootPolicy({minChildren: 3});
    expect(rejection({kind: 'move', nodeId: 'required', parentId: 'folder', position: 0}, bounded,
      [...graph(bounded), node('folder', 'root', 2, 'document', 'folder')]))
      .toMatchObject({status: 409, code: 'TreeChildBoundsViolation'});
  });
});

describe('remove reasons and promotion', () => {
  it.each([
    ['root', 'root'], ['required', 'required'], ['protected', 'policy-forbidden'],
  ] as const)('reports and enforces %s removal', (nodeId, removeReason) => {
    const hint = getTreeAuthoringHint(fixture(), graph(), nodeId);
    expect(hint.actions.remove).toBe(false);
    expect(hint.actions.removeReason).toBe(removeReason);
    expect(rejection({kind: 'remove', nodeId})).toMatchObject({
      status: 409,
      code: nodeId === 'root' ? 'TreeRootMutation' : nodeId === 'required' ? 'TreeRequiredPlacementViolation' : 'TreeRemoveDenied',
      details: {removeReason},
    });
  });

  it('protects required and forbidden descendants with deterministic precedence', () => {
    const both = [
      node('root', null, 0, 'document', 'root'),
      node('folder', 'root', 0, 'document', null),
      node('required', 'folder', 0, 'document', 'required'),
      node('protected', 'folder', 1, 'note', 'protected'),
    ];
    expect(getTreeAuthoringHint(fixture(), both, 'folder').actions.removeReason).toBe('required-descendant');
    const forbiddenOnly = [
      node('root', null, 0, 'document', 'root'),
      node('required', 'root', 0, 'document', 'required'),
      node('folder', 'root', 1, 'document', null),
      node('protected', 'folder', 0, 'note', 'protected'),
    ];
    expect(getTreeAuthoringHint(fixture(), forbiddenOnly, 'folder').actions.removeReason).toBe('forbidden-descendant');
  });

  it('validates promote and reports target bounds/admission failures exactly', () => {
    const nodes = [...graph(), node('folder', 'root', 2, 'document', 'folder'), node('child-a', 'folder', 0, 'note'), node('child-b', 'folder', 1, 'note')];
    expect(validateTreeMutation(fixture(), nodes, {kind: 'remove', nodeId: 'folder'})).toEqual({removal: 'promote'});

    const manifest = fixture();
    manifest.tree.root.authoring = rootPolicy({maxChildren: 3});
    expect(getTreeAuthoringHint(manifest, nodes, 'folder').actions).toMatchObject({remove: false, removeReason: 'child-count'});
    expect(rejection({kind: 'remove', nodeId: 'folder'}, manifest, nodes)).toMatchObject({code: 'TreeChildBoundsViolation'});

    manifest.tree.root.authoring = rootPolicy({addChildren: ['document']});
    expect(getTreeAuthoringHint(manifest, nodes, 'folder').actions).toMatchObject({remove: false, removeReason: 'invalid-promotion'});
    expect(rejection({kind: 'remove', nodeId: 'folder'}, manifest, nodes)).toMatchObject({code: 'TreePromoteDenied', details: {removeReason: 'invalid-promotion'}});
  });
});

describe('whole final graph invariants', () => {
  it('accepts a connected normalized graph with matching provenance', () => {
    expect(() => assertValidTreeGraph(fixture(), graph())).not.toThrow();
  });

  it.each([
    ['missing required', (nodes: TreePolicyNode[]) => nodes.filter((entry) => entry.id !== 'required'), 'TreeRequiredPlacementViolation'],
    ['duplicate optional', (nodes: TreePolicyNode[]) => [...nodes, node('optional', 'root', 2, 'note', 'optional'), node('optional-2', 'root', 3, 'note', 'optional')], 'TreePlacementConflict'],
    ['noncontiguous siblings', (nodes: TreePolicyNode[]) => nodes.map((entry) => entry.id === 'protected' ? {...entry, position: 3} : entry), 'TreeInvalidPosition'],
    ['content mismatch', (nodes: TreePolicyNode[]) => nodes.map((entry) => entry.id === 'protected' ? {...entry, content: {kind: 'document' as const, template: {id: 'x', version: '1.0.0', manifestHash: 'x'}}} : entry), 'TreeTemplateReferenceInvalid'],
    ['cycle', (nodes: TreePolicyNode[]) => nodes.map((entry) => entry.id === 'root' ? {...entry, parentId: 'required'} : entry), 'TreeCycle'],
  ] as const)('rejects %s', (_name, change, code) => {
    expect(() => assertValidTreeGraph(fixture(), change(graph()))).toThrow(expect.objectContaining({code}));
  });

  it('enforces the live 128-node and depth limits directly', () => {
    const nodes = graph();
    for (let index = nodes.length; index < 129; index += 1) nodes.push(node(`n${index}`, 'root', index - 1));
    expect(() => assertValidTreeGraph(fixture(), nodes)).toThrow(expect.objectContaining({code: 'TreeChildBoundsViolation', details: {limit: 128}}));

    const chain = [node('root', null, 0, 'document', 'root')];
    let parent = 'root';
    for (let depth = 2; depth <= 17; depth += 1) {
      chain.push(node(`d${depth}`, parent, 0, 'note'));
      parent = `d${depth}`;
    }
    expect(() => assertValidTreeGraph(fixture(), chain)).toThrow(expect.objectContaining({code: 'TreeDepth', details: {limit: 16}}));
  });
});
