import {describe, expect, it} from 'vitest';

import {parseTreeTemplateManifest, type TreeTemplateManifest} from '../templates/tree-manifest.js';
import type {TreeTemplatePin} from '../templates/default-tree.js';
import {templateManifestHash} from '../templates/validate.js';
import type {SectionSeedBlock} from './section-content.js';
import {
  buildTreeSnapshot,
  diffTreeSnapshots,
  orderSnapshotNodes,
  parseTreeSnapshot,
  validateTreeSnapshot,
  type TreeSnapshot,
} from './snapshot.js';
import type {TreeNodeRow} from './types.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;

function manifest(): TreeTemplateManifest {
  return parseTreeTemplateManifest({
    schema: 1,
    kind: 'tree',
    id: 'acme/tree',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Tree'},
    acl: {owner: {label: {en: 'Owner'}, capabilities: [...OWNER]}},
    authoring: {
      presence: 'optional',
      removal: 'subtree',
      addChildren: 'any',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
    },
    sectionTypes: {
      section: {
        label: {en: 'Section'},
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'section',
        label: {en: 'Tree'},
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'any',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: [],
      },
    },
  });
}

const PIN: TreeTemplatePin = {
  id: 'acme/tree',
  version: '1.0.0',
  manifestHash: templateManifestHash(manifest()),
};

function block(overrides: Partial<SectionSeedBlock> = {}): SectionSeedBlock {
  return {
    blockId: 'block-1',
    blockKey: 'summary',
    blockType: 'paragraph',
    ordinal: 0,
    label: {en: 'Summary'},
    instructions: {en: 'Summarize.'},
    required: true,
    readonly: false,
    locked: false,
    ...overrides,
  };
}

function row(overrides: Partial<TreeNodeRow> = {}): TreeNodeRow {
  return {
    id: 'root',
    documentId: 'tree-1',
    parentId: null,
    position: 0,
    kind: 'section',
    label: 'Root',
    contentDocumentId: 'content-root',
    content: {kind: 'document'},
    placementKey: 'root',
    sectionTypeKey: 'section',
    blocks: [],
    acl: {owner: [...OWNER]},
    ...overrides,
  };
}

function current() {
  return {source: 'mutation' as const, template: PIN, manifest: manifest()};
}

function snapshotNode(overrides: Record<string, unknown> = {}) {
  return {...buildTreeSnapshot([row()], current()).nodes[0]!, ...overrides};
}

describe('buildTreeSnapshot', () => {
  it('tags a tree-snapshot version 1 and includes each node block rows', () => {
    const snapshot = buildTreeSnapshot(
      [
        row({blocks: [block()]}),
        row({
          id: 'child',
          parentId: 'root',
          position: 0,
          label: 'Child',
          contentDocumentId: 'content-child',
          placementKey: null,
        }),
      ],
      current(),
    );
    expect(snapshot.kind).toBe('tree-snapshot');
    expect(snapshot.version).toBe(1);
    expect(snapshot.rootId).toBe('root');
    expect(snapshot.nodes[0]?.blocks).toEqual([block()]);
    expect(snapshot.nodes[1]?.blocks).toEqual([]);
    expect(snapshot.nodes[0]?.authoring.presence).toBe('required');
    expect(snapshot.nodes[0]?.acl.owner).toEqual([...OWNER]);
  });
});

describe('parseTreeSnapshot', () => {
  const valid = () => buildTreeSnapshot([row({blocks: [block()]})], current());

  it('round-trips a valid snapshot', () => {
    expect(parseTreeSnapshot(valid())).toEqual(valid());
  });

  it('rejects a missing or wrong envelope', () => {
    const value = valid() as unknown as Record<string, unknown>;
    expect(() => parseTreeSnapshot({...value, kind: undefined})).toThrow(/snapshot/i);
    expect(() => parseTreeSnapshot({...value, version: 2})).toThrow(/snapshot/i);
    expect(() => parseTreeSnapshot({...value, template: undefined})).toThrow(/snapshot/i);
  });

  it('rejects a node without blocks', () => {
    const value = valid();
    const node = {...value.nodes[0]!} as Partial<TreeSnapshot['nodes'][number]>;
    delete node.blocks;
    expect(() =>
      parseTreeSnapshot({...value, nodes: [node]}),
    ).toThrow(/snapshot/i);
  });

  it('rejects duplicate block keys and ids', () => {
    const value = valid();
    value.nodes[0]!.blocks = [
      block(),
      block({blockId: 'block-2', blockKey: 'summary', ordinal: 1}),
    ];
    expect(() => parseTreeSnapshot(value)).toThrow(/snapshot/i);

    const duplicateId = valid();
    duplicateId.nodes[0]!.blocks = [
      block(),
      block({blockId: 'block-1', blockKey: 'other', ordinal: 1}),
    ];
    expect(() => parseTreeSnapshot(duplicateId)).toThrow(/snapshot/i);
  });

  it('rejects orphaned, cyclic, duplicate-root, and unpositioned graphs', () => {
    const orphan = valid();
    orphan.nodes.push(snapshotNode({id: 'orphan', parentId: 'missing', contentDocumentId: 'orphan-content'}));
    expect(() => validateTreeSnapshot(orphan)).toThrow(/snapshot/i);

    const duplicateRoot = valid();
    duplicateRoot.nodes.push(snapshotNode({id: 'second-root', contentDocumentId: 'second-content'}));
    expect(() => validateTreeSnapshot(duplicateRoot)).toThrow(/snapshot/i);

    const duplicatePosition = valid();
    duplicatePosition.nodes.push(
      snapshotNode({id: 'a', parentId: 'root', position: 0, contentDocumentId: 'a-content'}),
      snapshotNode({id: 'b', parentId: 'root', position: 0, contentDocumentId: 'b-content'}),
    );
    expect(() => validateTreeSnapshot(duplicatePosition)).toThrow(/snapshot/i);
  });

  it('rejects blocks out of ordinal order', () => {
    const value = valid();
    value.nodes[0]!.blocks = [
      block({blockId: 'b1', blockKey: 'one', ordinal: 1}),
      block({blockId: 'b2', blockKey: 'two', ordinal: 0}),
    ];
    expect(() => parseTreeSnapshot(value)).toThrow(/snapshot/i);
  });
});

describe('diffTreeSnapshots', () => {
  it('compares node order, labels, blocks, and the template pin', () => {
    const from = buildTreeSnapshot(
      [
        row({blocks: [block()]}),
        row({id: 'child', parentId: 'root', position: 0, contentDocumentId: 'content-child'}),
      ],
      current(),
    );
    const to = buildTreeSnapshot(
      [
        row({blocks: [block({label: {en: 'Changed'}})]}),
        row({id: 'child', parentId: 'root', position: 0, contentDocumentId: 'content-child'}),
      ],
      {...current(), template: {...PIN, manifestHash: 'new-hash'}},
    );
    expect(diffTreeSnapshots(from, to)).toMatchObject({
      contentChanged: ['root'],
      templateChanged: true,
      added: [],
      removed: [],
      moved: [],
      renamed: [],
    });
  });
});

describe('orderSnapshotNodes', () => {
  it('returns root-first pre-order sorted by position then id', () => {
    const snapshot = buildTreeSnapshot(
      [
        row(),
        row({id: 'second', parentId: 'root', position: 1, contentDocumentId: 'c2'}),
        row({id: 'first', parentId: 'root', position: 0, contentDocumentId: 'c1'}),
        row({id: 'nested', parentId: 'first', position: 0, contentDocumentId: 'c3'}),
      ],
      current(),
    );
    expect(orderSnapshotNodes(snapshot).map((node) => node.id)).toEqual([
      'root',
      'first',
      'nested',
      'second',
    ]);
  });
});
