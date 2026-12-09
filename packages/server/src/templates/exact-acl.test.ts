import {describe, expect, it} from 'vitest';

import type {TreeClaims} from '../tree/claims.js';
import type {TreeCapability} from '../tree/types.js';
import {DEFAULT_TREE_MANIFEST} from './default-tree.js';
import {
  resolveExactTemplateNodeCapabilities,
  selectExactNodeAcl,
} from './exact-acl.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;
const ALL = new Set<TreeCapability>(OWNER);

function claims(
  role: TreeClaims['role'] = 'viewer',
  overrides: Partial<TreeClaims> = {},
): TreeClaims {
  return {role, scope: 'tree-wide', binding: {}, ...overrides};
}

describe('selectExactNodeAcl', () => {
  it('uses global, section-type, then placement ACL replacement order', () => {
    const manifest = structuredClone(DEFAULT_TREE_MANIFEST);
    manifest.acl = {
      owner: {label: 'Owner', capabilities: [...OWNER]},
      viewer: {label: 'Viewer', capabilities: ['read']},
      editor: {label: 'Editor', capabilities: ['read', 'comment', 'edit']},
    };
    const root = manifest.tree.root;
    const overview = root.children.find((child) => child.key === 'overview')!;

    expect(selectExactNodeAcl(manifest, {
      placementKey: null,
      sectionTypeKey: 'details',
    })).toEqual({
      owner: [...OWNER],
      viewer: ['read'],
      editor: ['read', 'comment', 'edit'],
    });

    manifest.sectionTypes.details!.acl = {
      owner: [...OWNER],
      viewer: ['read', 'comment'],
    };
    expect(selectExactNodeAcl(manifest, {
      placementKey: null,
      sectionTypeKey: 'details',
    })).toEqual({owner: [...OWNER], viewer: ['read', 'comment']});

    overview.acl = {owner: [...OWNER], viewer: ['read', 'edit']};
    expect(selectExactNodeAcl(manifest, {
      placementKey: 'overview',
      sectionTypeKey: 'overview',
    })).toEqual({owner: [...OWNER], viewer: ['read', 'edit']});
  });

  it('rejects an unknown placement/type pairing', () => {
    const manifest = structuredClone(DEFAULT_TREE_MANIFEST);
    expect(() => selectExactNodeAcl(manifest, {
      placementKey: 'overview',
      sectionTypeKey: 'details',
    })).toThrow(/does not use section type/i);
    expect(() => selectExactNodeAcl(manifest, {
      placementKey: null,
      sectionTypeKey: 'missing',
    })).toThrow(/unknown exact template section type/i);
  });
});

describe('resolveExactTemplateNodeCapabilities', () => {
  it('intersects literal roles with the parent capability set', () => {
    const capabilities = resolveExactTemplateNodeCapabilities({
      claims: claims('viewer'),
      nodeId: 'node-1',
      nodeAcl: {viewer: ['read', 'comment', 'edit']},
      parentCapabilities: new Set<TreeCapability>(['read', 'comment']),
    });
    expect([...capabilities].sort()).toEqual(['comment', 'read']);
  });

  it('applies bound node roles without granting manage_tree', () => {
    const capabilities = resolveExactTemplateNodeCapabilities({
      claims: claims('viewer', {
        nodeRoles: {'node-1': ['finance-reviewer']},
      }),
      nodeId: 'node-1',
      nodeAcl: {
        viewer: ['read'],
        'finance-reviewer': ['read', 'review', 'manage_tree'],
      },
      parentCapabilities: ALL,
    });
    expect([...capabilities].sort()).toEqual(['read', 'review']);
  });

  it('gives the reserved tree owner every capability', () => {
    const capabilities = resolveExactTemplateNodeCapabilities({
      claims: claims('owner'),
      nodeId: 'node-1',
      nodeAcl: {},
      parentCapabilities: new Set(),
    });
    expect([...capabilities].sort()).toEqual([...OWNER].sort());
  });
});
