// @vitest-environment node
import {describe, expect, it} from 'vitest';
import type {DocumentTreeNode, TreeDiff, TreeHistoryPage} from './api.js';
import {
  appendHistoryPage,
  canEditContent,
  outlineRows,
  planContentTokens,
  sectionAnchorId,
  versionMarks,
} from './tree.js';

function node(
  id: string,
  parentId: string | null,
  position: number,
): DocumentTreeNode {
  return {
    id,
    parentId,
    position,
    kind: 'section',
    label: id,
    contentDocumentId: `content-${id}`,
  };
}

function historyVersion(treeVersion: number): TreeHistoryPage['versions'][number] {
  return {
    treeVersion,
    source: 'mutation',
    actor: {id: 'actor-1', name: 'Owner'},
    createdAt: '2026-12-08T10:00:00.000Z',
    summary: `Version ${treeVersion}`,
    eventType: 'tree.node.moved',
    nodeId: 'child',
  };
}

describe('canEditContent', () => {
  it('allows only editors and owners to edit section content', () => {
    expect(
      (['viewer', 'commenter', 'editor', 'owner'] as const).map(canEditContent),
    ).toEqual([false, false, true, true]);
  });
});

describe('appendHistoryPage', () => {
  it('appends older versions without duplicates and carries the new cursor', () => {
    const current: TreeHistoryPage = {
      versions: [historyVersion(8), historyVersion(7)],
      nextBeforeVersion: 7,
    };
    const page: TreeHistoryPage = {
      versions: [historyVersion(7), historyVersion(6), historyVersion(5)],
      nextBeforeVersion: null,
    };

    expect(appendHistoryPage(current, page)).toEqual({
      versions: [
        historyVersion(8),
        historyVersion(7),
        historyVersion(6),
        historyVersion(5),
      ],
      nextBeforeVersion: null,
    });
    expect(current.versions.map((version) => version.treeVersion)).toEqual([8, 7]);
  });
});

describe('outlineRows', () => {
  it('returns a pre-order outline with sorted siblings and preserved depth', () => {
    const nodes = [
      node('root-last', null, 2),
      node('child-last', 'root-first', 2),
      node('grandchild', 'child-first', 0),
      node('root-first', null, 0),
      node('child-first', 'root-first', 1),
    ];

    const rows = outlineRows(nodes);

    expect(rows.map(({node: item}) => item.id)).toEqual([
      'root-first',
      'child-first',
      'grandchild',
      'child-last',
      'root-last',
    ]);
    expect(rows.map(({depth}) => depth)).toEqual([0, 1, 2, 1, 0]);
    expect(nodes.map(({id}) => id)).toEqual([
      'root-last',
      'child-last',
      'grandchild',
      'root-first',
      'child-first',
    ]);
  });
});

describe('sectionAnchorId', () => {
  it('returns a stable section anchor id derived from the node id', () => {
    expect(sectionAnchorId('abc')).toBe('section-abc');
    expect(sectionAnchorId('abc')).toBe(sectionAnchorId('abc'));
    expect(sectionAnchorId('other')).toBe('section-other');
  });
});

describe('planContentTokens', () => {
  it('preserves visible tokens and only requests missing visible documents', () => {
    const current = {
      'content-root-first': 'root-token',
      'content-child-first': 'child-token',
      'content-hidden': 'hidden-token',
    };
    const nodes = [
      node('root-first', null, 0),
      node('child-first', 'root-first', 0),
      node('child-last', 'root-first', 1),
    ];

    expect(planContentTokens(nodes, current)).toEqual({
      tokens: {
        'content-root-first': 'root-token',
        'content-child-first': 'child-token',
      },
      missingContentDocumentIds: ['content-child-last'],
    });
    expect(current).toEqual({
      'content-root-first': 'root-token',
      'content-child-first': 'child-token',
      'content-hidden': 'hidden-token',
    });
  });
});

describe('versionMarks', () => {
  it('turns each diff id list into a set', () => {
    const diff: TreeDiff = {
      added: ['added-a', 'added-b'],
      moved: ['moved'],
      renamed: ['renamed'],
      removed: ['removed-a', 'removed-b'],
    };

    expect(versionMarks(diff)).toEqual({
      added: new Set(['added-a', 'added-b']),
      moved: new Set(['moved']),
      renamed: new Set(['renamed']),
      removed: new Set(['removed-a', 'removed-b']),
    });
  });
});
