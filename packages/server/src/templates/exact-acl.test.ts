import {describe, expect, it} from 'vitest';

import type {TreeClaims} from '../tree/claims.js';
import {
  resolveExactTemplateNodeCapabilities,
  selectExactNodeAcl,
} from './exact-acl.js';
import {DEFAULT_TREE_MANIFEST} from './default-tree.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import type {NodeAcl, TreeCapability} from '../tree/types.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const ALL = new Set<TreeCapability>(OWNER);

const DEFAULT_ACL: NodeAcl = {
  owner: [...OWNER],
  viewer: ['read'],
  editor: ['read', 'comment', 'edit'],
  contributor: ['read', 'comment'],
};
const TYPE_ACL: NodeAcl = {
  owner: [...OWNER],
  viewer: ['read', 'edit'],
};
const PLACEMENT_ACL: NodeAcl = {
  owner: [...OWNER],
  viewer: ['comment'],
};

function manifest(): TreeTemplateManifest {
  const value = structuredClone(DEFAULT_TREE_MANIFEST);
  value.acl = {
    owner: {label: 'Owner', capabilities: [...OWNER]},
    viewer: {label: 'Viewer', capabilities: ['read']},
    editor: {label: 'Editor', capabilities: ['read', 'comment', 'edit']},
    contributor: {label: 'Contributor', capabilities: ['read', 'comment']},
  };
  return value;
}

function claims(
  role: TreeClaims['role'] = 'viewer',
  overrides: Partial<TreeClaims> = {},
): TreeClaims {
  return {role, scope: 'tree-wide', binding: {}, ...overrides};
}

function resolve(
  nodeAcl: NodeAcl,
  input: {
    claims?: TreeClaims;
    parentCapabilities?: ReadonlySet<TreeCapability>;
    ancestorPredicate?: boolean;
    nodeId?: string;
  } = {},
): Set<TreeCapability> {
  return resolveExactTemplateNodeCapabilities({
    claims: input.claims ?? claims('editor'),
    nodeId: input.nodeId ?? 'node-target',
    nodeAcl,
    parentCapabilities: input.parentCapabilities ?? ALL,
    ...(input.ancestorPredicate === undefined
      ? {}
      : {ancestorPredicate: input.ancestorPredicate}),
  });
}

describe('selectExactNodeAcl', () => {
  it('selects placement, section-type, then default as one complete map without merging', () => {
    for (const placement of [false, true]) {
      for (const type of [false, true]) {
        const value = manifest();
        if (type) value.sectionTypes.document!.acl = structuredClone(TYPE_ACL);
        if (placement) value.tree.root.acl = structuredClone(PLACEMENT_ACL);

        const expected = placement
          ? PLACEMENT_ACL
          : type
            ? TYPE_ACL
            : DEFAULT_ACL;
        expect(
          selectExactNodeAcl(value, {
            sectionTypeKey: 'document',
            placementKey: 'root',
          }),
        ).toEqual(expected);
      }
    }
  });

  it('uses the same precedence for type-driven nodes and does not add omitted roles', () => {
    for (let variant = 0; variant < 16; variant += 1) {
      const value = manifest();
      const typeAcl: NodeAcl = {
        owner: [...OWNER],
        ...(variant % 2 === 0 ? {viewer: variant % 4 === 0 ? ['edit'] : ['read', 'review']} : {}),
      };
      value.sectionTypes.document!.acl = structuredClone(typeAcl);
      expect(
        selectExactNodeAcl(value, {
          sectionTypeKey: 'document',
          placementKey: null,
        }),
      ).toEqual(typeAcl);
      expect(
        selectExactNodeAcl(value, {
          sectionTypeKey: 'document',
          placementKey: null,
        }),
      ).not.toHaveProperty('editor');
    }
  });

  it('fails closed for a missing placement, unknown type, or placement/type mismatch', () => {
    expect(() =>
      selectExactNodeAcl(manifest(), {
        sectionTypeKey: 'document',
        placementKey: 'missing',
      }),
    ).toThrow();
    expect(() =>
      selectExactNodeAcl(manifest(), {
        sectionTypeKey: 'missing',
        placementKey: null,
      }),
    ).toThrow();
    expect(() =>
      selectExactNodeAcl(manifest(), {
        sectionTypeKey: 'other',
        placementKey: 'root',
      }),
    ).toThrow();
  });

  it('does not select an inherited placement ACL', () => {
    const value = manifest();
    Object.setPrototypeOf(value.tree.root, {acl: PLACEMENT_ACL});
    expect(Object.hasOwn(value.tree.root, 'acl')).toBe(false);
    expect(
      selectExactNodeAcl(value, {
        sectionTypeKey: 'document',
        placementKey: 'root',
      }),
    ).toEqual(DEFAULT_ACL);
  });
});

describe('resolveExactTemplateNodeCapabilities', () => {
  it.each([
    [['edit'], new Set(['edit'])],
    [['read', 'edit'], new Set(['read', 'edit'])],
    [['comment'], new Set(['comment'])],
    [['review'], new Set(['review'])],
  ] as const)('uses only literal capabilities: %s', (granted, expected) => {
    expect(resolve({editor: [...granted]})).toEqual(expected);
  });

  it('denies omitted roles and capabilities without inheriting map entries', () => {
    expect(resolve({viewer: ['read']}, {claims: claims('editor')})).toEqual(new Set());
    expect(
      resolve({editor: ['read', 'comment', 'edit']}).has('review'),
    ).toBe(false);

    const inherited = Object.create({editor: ['read', 'edit']}) as NodeAcl;
    expect(resolve(inherited)).toEqual(new Set());
  });

  it('intersects literal grants with the parent without widening', () => {
    expect(
      resolve(
        {editor: ['read', 'comment', 'edit', 'review']},
        {parentCapabilities: new Set(['read', 'review'])},
      ),
    ).toEqual(new Set(['read', 'review']));
  });

  it('uses only the base role for an ancestor predicate', () => {
    expect(
      resolve(
        {viewer: ['read'], contributor: ['comment', 'edit']},
        {
          claims: claims('viewer', {
            nodeRoles: {'node-target': ['contributor']},
          }),
          ancestorPredicate: true,
        },
      ),
    ).toEqual(new Set(['read']));
  });

  it('gives only the unbound tree-wide reserved owner every capability despite corrupt ACL data', () => {
    expect(resolve({}, {claims: claims('owner')})).toEqual(ALL);
    expect(
      resolve(
        {owner: [...OWNER]},
        {
          claims: claims('owner', {
            scope: 'section',
            binding: {nodeId: 'node-target', documentId: 'content-target'},
          }),
        },
      ),
    ).toEqual(new Set());
  });

  it('never lets a non-owner or nested role manufacture manage_tree', () => {
    expect(
      resolve({editor: ['read', 'manage_tree']}),
    ).toEqual(new Set(['read']));
    expect(
      resolve(
        {owner: [...OWNER]},
        {
          claims: claims('viewer', {
            nodeRoles: {'node-target': ['owner']},
          }),
        },
      ),
    ).toEqual(new Set());
  });

  it('keeps undeclared nested roles inert with no base-owner fallback', () => {
    expect(
      resolve(
        {owner: [...OWNER], viewer: ['read']},
        {
          claims: claims('viewer', {
            nodeRoles: {'node-target': ['undeclared-role']},
          }),
        },
      ),
    ).toEqual(new Set(['read']));
  });
});
