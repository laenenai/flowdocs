import {describe, expect, it} from 'vitest';

import type {NodeAcl, TreeClaims, TreeNodeRow} from './types.js';
import {filterTree, resolveNodeCapabilities, visibleNodeIds} from './visibility.js';

const ROOT = 'node-root';
const FINANCE = 'node-finance';
const LEGAL = 'node-legal';
const LEGAL_CHILD = 'node-legal-child';
const APPENDIX = 'node-appendix';

const ACL_READ_EDIT: NodeAcl = {viewer: ['read'], editor: ['read', 'edit']};

function node(input: {
  id: string;
  parentId: string | null;
  position: number;
  label: string;
  acl: NodeAcl;
}): TreeNodeRow {
  return {
    id: input.id,
    documentId: 'doc-tree',
    parentId: input.parentId,
    position: input.position,
    kind: 'section',
    label: input.label,
    contentDocumentId: `content-${input.id}`,
    acl: input.acl,
  };
}

const rows: TreeNodeRow[] = [
  node({
    id: ROOT,
    parentId: null,
    position: 0,
    label: 'Agreement',
    acl: ACL_READ_EDIT,
  }),
  node({
    id: FINANCE,
    parentId: ROOT,
    position: 0,
    label: 'Finance',
    acl: {viewer: [], editor: ['read', 'edit']},
  }),
  node({
    id: LEGAL,
    parentId: ROOT,
    position: 1,
    label: 'Legal',
    acl: {viewer: [], editor: []},
  }),
  node({
    id: LEGAL_CHILD,
    parentId: LEGAL,
    position: 0,
    label: 'Legal child',
    acl: {viewer: ['read'], editor: ['read']},
  }),
  node({
    id: APPENDIX,
    parentId: ROOT,
    position: 2,
    label: 'Appendix',
    acl: {viewer: ['read'], editor: ['read']},
  }),
];

function snapshot(claims: TreeClaims) {
  return filterTree({
    documentId: 'doc-tree',
    treeVersion: 7,
    rows,
    claims,
  });
}

describe('tree visibility projection', () => {
  it('omits hidden nodes and reindexes visible sibling positions', () => {
    const result = snapshot({role: 'viewer'});

    expect(result.treeVersion).toBe(7);
    expect(result.rootId).toBe(ROOT);
    expect(result.nodes.map((entry) => entry.id)).toEqual([ROOT, APPENDIX]);
    expect(result.nodes.map((entry) => entry.position)).toEqual([0, 0]);
    expect(result.nodes.find((entry) => entry.id === APPENDIX)?.parentId).toBe(
      ROOT,
    );
  });

  it('never makes a child visible under a hidden parent', () => {
    const result = snapshot({role: 'viewer'});
    expect(visibleNodeIds(result).has(LEGAL_CHILD)).toBe(false);
    expect(result.nodes.some((entry) => entry.label === 'Legal child')).toBe(
      false,
    );
  });

  it('lets a section editor see an editable section but not a restricted one', () => {
    const result = snapshot({role: 'editor'});
    expect(result.nodes.map((entry) => entry.id)).toEqual([
      ROOT,
      FINANCE,
      APPENDIX,
    ]);
    expect(result.nodes.map((entry) => entry.position)).toEqual([0, 0, 1]);
    expect(visibleNodeIds(result).has(LEGAL_CHILD)).toBe(false);
  });

  it('lets the owner see every node', () => {
    const result = snapshot({role: 'owner'});
    expect(result.nodes.map((entry) => entry.id)).toEqual([
      ROOT,
      FINANCE,
      LEGAL,
      LEGAL_CHILD,
      APPENDIX,
    ]);
  });

  it('cannot grant a child capability the parent does not grant', () => {
    const restrictedRoot = [
      node({
        id: ROOT,
        parentId: null,
        position: 0,
        label: 'Agreement',
        acl: {editor: ['read']},
      }),
      node({
        id: FINANCE,
        parentId: ROOT,
        position: 0,
        label: 'Finance',
        acl: {viewer: ['read']},
      }),
    ];
    const result = filterTree({
      documentId: 'doc-tree',
      treeVersion: 1,
      rows: restrictedRoot,
      claims: {role: 'viewer'},
    });
    expect(result.rootId).toBeNull();
    expect(result.nodes).toEqual([]);
  });

  it('adds node-scoped named roles on top of the base role', () => {
    const result = filterTree({
      documentId: 'doc-tree',
      treeVersion: 1,
      rows: [
        node({
          id: ROOT,
          parentId: null,
          position: 0,
          label: 'Agreement',
          acl: {viewer: ['read']},
        }),
        node({
          id: FINANCE,
          parentId: ROOT,
          position: 0,
          label: 'Finance',
          acl: {viewer: [], 'finance-reviewer': ['read']},
        }),
      ],
      claims: {
        role: 'viewer',
        nodeRoles: {[FINANCE]: ['finance-reviewer']},
      },
    });
    expect(result.nodes.map((entry) => entry.id)).toEqual([ROOT, FINANCE]);
  });

  it('expands edit into read and comment, and intersects with the parent', () => {
    const capabilities = resolveNodeCapabilities({
      claims: {role: 'editor'},
      nodeId: FINANCE,
      nodeAcl: {editor: ['edit']},
      parentCapabilities: new Set(['read', 'comment', 'edit']),
    });
    expect(capabilities).toEqual(new Set(['read', 'comment', 'edit']));
  });

  it('serializes no hidden IDs or labels for a limited caller', () => {
    const serialized = JSON.stringify(snapshot({role: 'viewer'}));
    for (const hidden of [LEGAL, LEGAL_CHILD, 'Legal', 'Legal child']) {
      expect(serialized).not.toContain(hidden);
    }
  });
});
