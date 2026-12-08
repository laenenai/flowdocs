import {describe, expect, it} from 'vitest';

import {HttpError} from '../types.js';
import {
  buildTreeSnapshot,
  diffTreeSnapshots,
  orderSnapshotNodes,
  parseTreeSnapshot,
  validateTreeSnapshot,
  type SnapshotNode,
  type TreeSnapshotState,
} from './snapshot.js';
import type {TreeNodeRow} from './types.js';

function snapshotOf(
  nodes: Array<Partial<SnapshotNode> & Pick<SnapshotNode, 'id'>>,
): TreeSnapshotState {
  return {
    schema: 1,
    rootId: nodes[0]!.id,
    nodes: nodes.map((node, index) => ({
      parentId: index === 0 ? null : 'root',
      position: index,
      kind: 'section',
      label: node.id,
      contentDocumentId: `content-${node.id}`,
      acl: {},
      ...node,
    })),
  };
}

function expectInvalid(run: () => unknown): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HttpError);
    const httpError = error as HttpError;
    expect(httpError.status).toBe(409);
    expect(httpError.code).toBe('TreeSnapshotInvalid');
    return;
  }
  expect.unreachable('expected snapshot validation to throw');
}

function row(overrides: Partial<TreeNodeRow> & Pick<TreeNodeRow, 'id'>): TreeNodeRow {
  return {
    documentId: 'doc-tree',
    parentId: 'root',
    position: 0,
    kind: 'section',
    label: overrides.id,
    contentDocumentId: `content-${overrides.id}`,
    acl: {},
    ...overrides,
  };
}

/** A chain root -> n1 -> n2 -> ... with one node per depth level. */
function chainOf(depth: number): TreeSnapshotState {
  const nodes: Array<Partial<SnapshotNode> & Pick<SnapshotNode, 'id'>> = [{id: 'root'}];
  for (let level = 2; level <= depth; level += 1) {
    nodes.push({
      id: `n${level - 1}`,
      parentId: level === 2 ? 'root' : `n${level - 2}`,
      position: 0,
    });
  }
  return snapshotOf(nodes);
}

describe('buildTreeSnapshot', () => {
  it('maps rows, preserves ACLs, and tags the schema', () => {
    const snapshot = buildTreeSnapshot([
      row({
        id: 'root',
        parentId: null,
        position: 0,
        label: 'Home',
        acl: {owner: ['manage_tree']},
      }),
      row({
        id: 'child',
        parentId: 'root',
        position: 3,
        label: 'Child',
        acl: {editor: ['edit'], viewer: ['read']},
      }),
    ]);

    expect(snapshot).toEqual({
      schema: 1,
      rootId: 'root',
      nodes: [
        {
          id: 'root',
          parentId: null,
          position: 0,
          kind: 'section',
          label: 'Home',
          contentDocumentId: 'content-root',
          acl: {owner: ['manage_tree']},
        },
        {
          id: 'child',
          parentId: 'root',
          position: 3,
          kind: 'section',
          label: 'Child',
          contentDocumentId: 'content-child',
          acl: {editor: ['edit'], viewer: ['read']},
        },
      ],
    });
  });

  it('throws when no row is a root', () => {
    expect(() => buildTreeSnapshot([row({id: 'child', parentId: 'root'})])).toThrowError(
      'Tree has no root',
    );
  });
});

describe('parseTreeSnapshot', () => {
  it('returns a valid snapshot unchanged', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    expect(parseTreeSnapshot(snapshot)).toEqual(snapshot);
  });

  it('rejects a non-object envelope', () => {
    expectInvalid(() => parseTreeSnapshot(null));
    expectInvalid(() => parseTreeSnapshot('snapshot'));
    expectInvalid(() => parseTreeSnapshot([]));
  });

  it('rejects an unsupported schema', () => {
    expectInvalid(() => parseTreeSnapshot({schema: 3, rootId: 'root', nodes: []}));
  });

  it('dual-reads schema 2 and preserves its current-pin and full nested bonds', () => {
    const value = {
      schema: 2, source: 'mutation', policySource: 'pinned-template', rootId: 'root',
      template: {id: 'acme/tree', version: '1.2.0', manifestHash: 'sha256:tree'},
      nodes: [{
        id: 'root', parentId: null, position: 0, kind: 'section', label: 'Root',
        contentDocumentId: 'doc-root',
        content: {kind: 'document', template: {id: 'acme/nested', version: '2.0.0', manifestHash: 'sha256:nested'}},
        placementKey: 'root', sectionTypeKey: 'document',
        authoring: {
          presence: 'required', removal: 'forbid', addChildren: 'any', minChildren: 0,
          maxChildren: null, renamable: true, movable: {reorder: false, reparent: false},
        },
        acl: {owner: ['read', 'manage_tree']},
      }],
    };
    expect(parseTreeSnapshot(value)).toEqual(value);
    expect(parseTreeSnapshot({...value, source: 'restore'})).toMatchObject({schema: 2, source: 'restore'});
  });

  it.each([
    ['missing nested hash', {id: 'acme/nested', version: '2.0.0'}],
    ['bare nested id', {id: 'acme/nested'}],
    ['missing nested version', {id: 'acme/nested', manifestHash: 'sha256:nested'}],
  ])('rejects schema-2 provenance with %s', (_name, template) => {
    const valid = parseTreeSnapshot({
      schema: 2, source: 'instantiate', policySource: 'pinned-template', rootId: 'root',
      template: {id: 'acme/tree', version: '1.2.0', manifestHash: 'sha256:tree'},
      nodes: [{
        id: 'root', parentId: null, position: 0, kind: 'section', label: 'Root', contentDocumentId: 'doc-root',
        content: {kind: 'document', template: null}, placementKey: 'root', sectionTypeKey: 'document',
        authoring: {presence: 'required', removal: 'forbid', addChildren: 'none', minChildren: 0, maxChildren: null, renamable: true, movable: {reorder: false, reparent: false}},
        acl: {},
      }],
    }) as unknown as {nodes: Array<{content: {template: unknown}}>};
    valid.nodes[0]!.content.template = template;
    expectInvalid(() => parseTreeSnapshot(valid));
  });

  it('rejects malformed pins and unknown descriptor/policy fields in schema 2', () => {
    const valid = {
      schema: 2, source: 'mutation', policySource: 'pinned-template', rootId: 'root',
      template: {id: 'acme/tree', version: '1.2.0', manifestHash: 'sha256:tree'},
      nodes: [{
        id: 'root', parentId: null, position: 0, kind: 'section', label: 'Root', contentDocumentId: 'doc-root',
        content: {kind: 'document', template: null}, placementKey: 'root', sectionTypeKey: 'document',
        authoring: {presence: 'required', removal: 'forbid', addChildren: 'none', minChildren: 0, maxChildren: null, renamable: true, movable: {reorder: false, reparent: false}},
        acl: {},
      }],
    };
    expectInvalid(() => parseTreeSnapshot({...valid, template: {...valid.template, version: 'latest'}}));
    expectInvalid(() => parseTreeSnapshot({
      ...valid,
      nodes: [{...valid.nodes[0], content: {kind: 'document', template: null, unexpected: true}}],
    }));
    expectInvalid(() => parseTreeSnapshot({
      ...valid,
      nodes: [{...valid.nodes[0], authoring: {...valid.nodes[0]!.authoring, unexpected: true}}],
    }));
    expectInvalid(() => parseTreeSnapshot({...valid, unexpected: true}));
    expectInvalid(() => parseTreeSnapshot({
      ...valid,
      nodes: [{...valid.nodes[0], unexpected: true}],
    }));
    expectInvalid(() => parseTreeSnapshot({
      ...valid,
      nodes: [{
        ...valid.nodes[0],
        authoring: {
          ...valid.nodes[0]!.authoring,
          movable: {reorder: false, reparent: false, unexpected: true},
        },
      }],
    }));
  });

  it('rejects a missing rootId', () => {
    expectInvalid(() => parseTreeSnapshot({schema: 1, nodes: []}));
  });

  it('rejects non-array nodes', () => {
    expectInvalid(() => parseTreeSnapshot({schema: 1, rootId: 'root', nodes: {}}));
  });

  it('validates node contents, not just the envelope', () => {
    expectInvalid(() =>
      parseTreeSnapshot({
        schema: 1,
        rootId: 'root',
        nodes: [
          {
            id: 'root',
            parentId: null,
            position: 0,
            kind: 'section',
            label: '',
            contentDocumentId: 'content-root',
            acl: {},
          },
        ],
      }),
    );
  });
});

describe('validateTreeSnapshot', () => {
  it('accepts a valid tree', () => {
    expect(() =>
      validateTreeSnapshot(
        snapshotOf([{id: 'root'}, {id: 'a', position: 0}, {id: 'b', position: 1}]),
      ),
    ).not.toThrow();
  });

  it('rejects a snapshot with no root', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[0]!.parentId = 'child';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a snapshot with two roots', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[1]!.parentId = null;
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a rootId that does not match the root', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.rootId = 'child';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a missing parent', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[1]!.parentId = 'ghost';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a cycle that never reaches the root', () => {
    const snapshot = snapshotOf([
      {id: 'root'},
      {id: 'a', parentId: 'b'},
      {id: 'b', parentId: 'a'},
    ]);
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a disconnected node whose parent chain loops', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'orphan'}]);
    snapshot.nodes[1]!.parentId = 'orphan';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a node deeper than 16 levels', () => {
    expectInvalid(() => validateTreeSnapshot(chainOf(17)));
  });

  it('accepts a node at exactly 16 levels', () => {
    expect(() => validateTreeSnapshot(chainOf(16))).not.toThrow();
  });

  it('rejects a duplicate node id', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}, {id: 'child', position: 2}]);
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a duplicate content document id', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[1]!.contentDocumentId = 'content-root';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a negative position', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[1]!.position = -1;
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a non-integer position', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[1]!.position = 1.5;
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it.each([Number.MAX_SAFE_INTEGER + 1, 2147483648])(
    'rejects a position outside the safe PostgreSQL integer range: %s',
    (position) => {
      const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
      snapshot.nodes[1]!.position = position;
      expectInvalid(() => validateTreeSnapshot(snapshot));
    },
  );

  it('rejects duplicate sibling positions', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'a'}, {id: 'b'}]);
    snapshot.nodes[2]!.position = snapshot.nodes[1]!.position;
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects an empty label', () => {
    const snapshot = snapshotOf([{id: 'root'}, {id: 'child'}]);
    snapshot.nodes[1]!.label = '';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects a non-section kind', () => {
    const snapshot = snapshotOf([{id: 'root'}]);
    (snapshot.nodes[0] as {kind: string}).kind = 'document';
    expectInvalid(() => validateTreeSnapshot(snapshot));
  });

  it('rejects an acl that is null or an array', () => {
    const snapshot = snapshotOf([{id: 'root'}]);
    (snapshot.nodes[0] as unknown as {acl: unknown}).acl = null;
    expectInvalid(() => validateTreeSnapshot(snapshot));

    const arrayAcl = snapshotOf([{id: 'root'}]);
    (arrayAcl.nodes[0] as unknown as {acl: unknown}).acl = [];
    expectInvalid(() => validateTreeSnapshot(arrayAcl));
  });
});

describe('diffTreeSnapshots', () => {
  const current = snapshotOf([
    {id: 'root'},
    {id: 'keep', position: 1},
    {id: 'mover', position: 2},
    {id: 'renamer', position: 3},
    {id: 'remove-me', position: 4},
    {id: 'reparent', position: 5},
  ]);

  const target = snapshotOf([
    {id: 'root'},
    {id: 'keep', position: 1},
    {id: 'renamer', position: 3, label: 'Renamed'},
    {id: 'mover', position: 4},
    {id: 'reparent', position: 5, parentId: 'keep'},
    {id: 'added', position: 6},
  ]);

  it('reports changes in the current -> target direction', () => {
    expect(diffTreeSnapshots(current, target)).toEqual({
      added: ['added'],
      removed: ['remove-me'],
      moved: ['mover', 'reparent'],
      renamed: ['renamer'],
      contentChanged: [],
      templateChanged: false,
      policyChanged: [],
      capabilitiesChanged: [],
    });
  });

  it('treats the reverse direction as the inverse', () => {
    expect(diffTreeSnapshots(target, current)).toEqual({
      added: ['remove-me'],
      removed: ['added'],
      moved: ['mover', 'reparent'],
      renamed: ['renamer'],
      contentChanged: [],
      templateChanged: false,
      policyChanged: [],
      capabilitiesChanged: [],
    });
  });

  it('reports nothing for an unchanged snapshot', () => {
    expect(diffTreeSnapshots(current, current)).toEqual({
      added: [],
      removed: [],
      moved: [],
      renamed: [],
      contentChanged: [],
      templateChanged: false,
      policyChanged: [],
      capabilitiesChanged: [],
    });
  });

  it('sorts every collection', () => {
    const from = snapshotOf([
      {id: 'root'},
      {id: 'zulu'},
      {id: 'yankee'},
      {id: 'xray'},
      {id: 'whiskey'},
    ]);
    const to = snapshotOf([{id: 'root'}, {id: 'bravo'}, {id: 'alpha'}, {id: 'charlie'}]);
    expect(diffTreeSnapshots(from, to)).toEqual({
      added: ['alpha', 'bravo', 'charlie'],
      removed: ['whiskey', 'xray', 'yankee', 'zulu'],
      moved: [],
      renamed: [],
      contentChanged: [],
      templateChanged: false,
      policyChanged: [],
      capabilitiesChanged: [],
    });
  });
});

describe('orderSnapshotNodes', () => {
  it('returns root-first pre-order even when input is shuffled', () => {
    const snapshot = snapshotOf([
      {id: 'root'},
      {id: 'b', position: 1},
      {id: 'a', position: 0},
      {id: 'b-child', parentId: 'b', position: 0},
      {id: 'a-child', parentId: 'a', position: 0},
    ]);
    snapshot.nodes.reverse();

    expect(orderSnapshotNodes(snapshot).map((node) => node.id)).toEqual([
      'root',
      'a',
      'a-child',
      'b',
      'b-child',
    ]);
  });

  it('breaks position ties by id', () => {
    const snapshot = snapshotOf([
      {id: 'root'},
      {id: 'zeta', position: 0},
      {id: 'alpha', position: 0},
    ]);

    expect(orderSnapshotNodes(snapshot).map((node) => node.id)).toEqual([
      'root',
      'alpha',
      'zeta',
    ]);
  });
});
