import {describe, expect, expectTypeOf, it} from 'vitest';

import type {TreeClaims as ExactTreeClaims} from './claims.js';
import type {
  NodeAcl,
  ScopedTreeSnapshot,
  TreeClaims,
  TreeNodeRow,
  TreeWideTreeSnapshot,
  VisibleTreeNode,
} from './types.js';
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
    blocks: [],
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

function snapshot(claims: TreeClaims): TreeWideTreeSnapshot {
  const result = filterTree({
    documentId: 'doc-tree',
    treeVersion: 7,
    rows,
    claims,
    capabilityMode: 'legacy-implied',
  });
  if (result.scope === 'section') throw new Error('Legacy claims produced a scoped snapshot');
  return result;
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
      capabilityMode: 'legacy-implied',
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
      capabilityMode: 'legacy-implied',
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

  it.each(['comment', 'review'] as const)(
    'keeps legacy %s implying read',
    (capability) => {
      expect(
        resolveNodeCapabilities({
          claims: {role: 'viewer'},
          nodeId: ROOT,
          nodeAcl: {viewer: [capability]},
          parentCapabilities: new Set([capability, 'read']),
        }),
      ).toEqual(new Set([capability, 'read']));
    },
  );
});

function exactClaims(
  role: ExactTreeClaims['role'] = 'viewer',
  overrides: Partial<ExactTreeClaims> = {},
): ExactTreeClaims {
  return {role, scope: 'tree-wide', binding: {}, ...overrides};
}

function exactSnapshot(claims: ExactTreeClaims, exactRows: TreeNodeRow[]) {
  return filterTree({
    documentId: 'doc-tree',
    treeVersion: 19,
    rows: exactRows,
    claims,
    capabilityMode: 'template-exact',
  });
}

describe('template-exact tree visibility', () => {
  it('hides an edit-only root instead of implying read and exposing its subtree', () => {
    const result = exactSnapshot(exactClaims('editor'), [
      node({
        id: ROOT,
        parentId: null,
        position: 0,
        label: 'Edit only',
        acl: {editor: ['edit']},
      }),
      node({
        id: FINANCE,
        parentId: ROOT,
        position: 0,
        label: 'Must stay hidden',
        acl: {editor: ['read', 'edit']},
      }),
    ]);

    expect(result.rootId).toBeNull();
    expect(result.nodes).toEqual([]);
  });

  it('returns only the visible bound node without global or structural side channels', () => {
    const target = {
      ...node({
        id: FINANCE,
        parentId: ROOT,
        position: 4,
        label: 'Bound host section',
        acl: {viewer: ['read', 'edit'], contributor: ['comment']},
      }),
      contentDocumentId: 'content-finance',
      content: {
        kind: 'host' as const,
        hostType: 'tasks',
        hostConfig: {visibleConfig: 'safe'},
      },
      placementKey: 'finance',
      sectionTypeKey: 'work',
    };
    const hiddenSibling = {
      ...node({
        id: LEGAL,
        parentId: ROOT,
        position: 5,
        label: 'Hidden sibling secret',
        acl: {viewer: []},
      }),
      content: {
        kind: 'host' as const,
        hostType: 'tasks',
        hostConfig: {secret: 'sibling-config'},
      },
    };
    const descendant = {
      ...node({
        id: LEGAL_CHILD,
        parentId: FINANCE,
        position: 0,
        label: 'Descendant secret',
        acl: {viewer: ['read']},
      }),
      content: {
        kind: 'host' as const,
        hostType: 'tasks',
        hostConfig: {secret: 'descendant-config'},
      },
    };
    const result = exactSnapshot(
      exactClaims('viewer', {
        scope: 'section',
        binding: {nodeId: FINANCE, documentId: 'content-finance'},
        nodeRoles: {[FINANCE]: ['contributor']},
      }),
      [
        node({
          id: ROOT,
          parentId: null,
          position: 0,
          label: 'Ancestor secret',
          acl: {viewer: ['read', 'comment', 'edit']},
        }),
        target,
        hiddenSibling,
        descendant,
      ],
    );

    expect(result).toEqual({
      scope: 'section',
      documentId: 'doc-tree',
      rootId: null,
      nodes: [
        {
          id: FINANCE,
          kind: 'section',
          label: 'Bound host section',
          contentDocumentId: 'content-finance',
          content: {
            kind: 'host',
            hostType: 'tasks',
            hostConfig: {visibleConfig: 'safe'},
          },
          placementKey: 'finance',
          sectionTypeKey: 'work',
          capabilities: {
            read: true,
            comment: true,
            edit: true,
            review: false,
            manage_tree: false,
          },
        },
      ],
    });
    expect(result).not.toHaveProperty('treeVersion');
    expect(result.nodes[0]).not.toHaveProperty('parentId');
    expect(result.nodes[0]).not.toHaveProperty('position');

    const serialized = JSON.stringify(result);
    for (const secret of [
      'Ancestor secret',
      'Hidden sibling secret',
      'sibling-config',
      'Descendant secret',
      'descendant-config',
      'treeVersion',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('does not let bound or foreign node roles repair a denied ancestor predicate', () => {
    const result = exactSnapshot(
      exactClaims('viewer', {
        scope: 'section',
        binding: {nodeId: FINANCE, documentId: 'content-finance'},
        nodeRoles: {
          [ROOT]: ['contributor'],
          [FINANCE]: ['contributor'],
        },
      }),
      [
        node({
          id: ROOT,
          parentId: null,
          position: 0,
          label: 'Forbidden ancestor',
          acl: {viewer: [], contributor: ['read']},
        }),
        node({
          id: FINANCE,
          parentId: ROOT,
          position: 0,
          label: 'Bound target',
          acl: {viewer: ['read'], contributor: ['read', 'edit']},
        }),
      ],
    );

    expect(result).toEqual({scope: 'section', documentId: 'doc-tree', rootId: null, nodes: []});
    expect(result).not.toHaveProperty('treeVersion');
  });

  it.each([
    [{nodeId: LEGAL, documentId: 'content-finance'}],
    [{nodeId: FINANCE, documentId: 'content-other'}],
    [{nodeId: FINANCE}],
    [{documentId: 'content-finance'}],
  ])('requires the exact current scoped binding: %s', (binding) => {
    const result = exactSnapshot(
      exactClaims('viewer', {scope: 'section', binding}),
      [
        node({
          id: ROOT,
          parentId: null,
          position: 0,
          label: 'Root',
          acl: {viewer: ['read']},
        }),
        node({
          id: FINANCE,
          parentId: ROOT,
          position: 0,
          label: 'Target',
          acl: {viewer: ['read']},
        }),
      ],
    );
    expect(result.nodes).toEqual([]);
    expect(result.rootId).toBeNull();
  });

  it('discriminates version-free scoped and version-bearing tree-wide snapshots', () => {
    expectTypeOf<ScopedTreeSnapshot['treeVersion']>().toEqualTypeOf<undefined>();
    expectTypeOf<TreeWideTreeSnapshot['treeVersion']>().toEqualTypeOf<number>();
    expectTypeOf<VisibleTreeNode['parentId']>().toEqualTypeOf<string | null>();
    expectTypeOf<VisibleTreeNode['position']>().toEqualTypeOf<number>();

    const inputRows = [
      node({
        id: ROOT,
        parentId: null,
        position: 0,
        label: 'Root',
        acl: {viewer: ['read']},
      }),
    ];
    const scoped = exactSnapshot(
      exactClaims('viewer', {
        scope: 'section',
        binding: {nodeId: ROOT, documentId: 'content-node-root'},
      }),
      inputRows,
    );
    expect(scoped.scope).toBe('section');
    expect(scoped).not.toHaveProperty('treeVersion');
    if (scoped.scope === 'section') {
      expectTypeOf(scoped).toEqualTypeOf<ScopedTreeSnapshot>();
      expectTypeOf(scoped.treeVersion).toEqualTypeOf<undefined>();
    }

    const treeWide = exactSnapshot(exactClaims('viewer'), inputRows);
    expect(treeWide.scope).toBeUndefined();
    expect(treeWide.treeVersion).toBe(19);
    expect(treeWide.nodes[0]).toMatchObject({parentId: null, position: 0});
    if (treeWide.scope !== 'section') {
      expectTypeOf(treeWide).toEqualTypeOf<TreeWideTreeSnapshot>();
      expectTypeOf(treeWide.treeVersion).toEqualTypeOf<number>();
    }
  });

  it('reindexes visible siblings and omits every hidden subtree descriptor in exact mode', () => {
    const result = exactSnapshot(
      exactClaims('viewer'),
      rows.map((row) => ({
        ...row,
        content: {
          kind: 'host' as const,
          hostType: 'tasks',
          hostConfig: {node: row.id, secret: `config-${row.id}`},
        },
        placementKey: row.id,
        sectionTypeKey: 'document',
      })),
    );

    if (result.scope === 'section') throw new Error('Tree-wide claims produced a scoped snapshot');
    expect(result.nodes.map((entry) => entry.id)).toEqual([ROOT, APPENDIX]);
    expect(result.nodes.map((entry) => entry.position)).toEqual([0, 0]);
    expect(result.nodes[0]?.capabilities).toEqual({
      read: true,
      comment: false,
      edit: false,
      review: false,
      manage_tree: false,
    });
    const serialized = JSON.stringify(result);
    for (const hidden of [LEGAL, LEGAL_CHILD, `config-${LEGAL}`, `config-${LEGAL_CHILD}`]) {
      expect(serialized).not.toContain(hidden);
    }
  });
});
