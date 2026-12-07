import {describe, expect, it} from 'vitest';

import {filterTreeEvent, projectTreeEvent, treeChanged} from './events.js';
import type {TreeEvent, TreeSnapshot} from './types.js';

const MOVED: TreeEvent = {
  type: 'tree.node.moved',
  treeVersion: 12,
  nodeId: 'node-visible',
  parentId: 'node-root',
  position: 2,
  at: '2026-12-08T10:00:00.000Z',
};

function snapshot(
  nodes: Array<{id: string; parentId: string | null; position: number}>,
): TreeSnapshot {
  return {
    documentId: 'doc-tree',
    treeVersion: 12,
    rootId: nodes[0]?.id ?? null,
    nodes: nodes.map((node) => ({
      ...node,
      kind: 'section',
      label: `label-${node.id}`,
      contentDocumentId: `content-${node.id}`,
    })),
  };
}

describe('projectTreeEvent', () => {
  it('projects a visible move into the caller position, not the raw position', () => {
    const projected = projectTreeEvent(
      MOVED,
      snapshot([
        {id: 'node-root', parentId: null, position: 0},
        {id: 'node-visible', parentId: 'node-root', position: 0},
        {id: 'node-appendix', parentId: 'node-root', position: 1},
      ]),
    );

    expect(projected).toMatchObject({
      type: 'tree.node.moved',
      nodeId: 'node-visible',
      parentId: 'node-root',
      position: 0,
    });
    expect(JSON.stringify(projected)).not.toContain('"position":2');
  });

  it('never forwards a hidden raw parent id', () => {
    const projected = projectTreeEvent(
      {...MOVED, parentId: 'node-hidden', position: 9},
      snapshot([
        {id: 'node-root', parentId: null, position: 0},
        {id: 'node-visible', parentId: 'node-root', position: 0},
      ]),
    );

    expect(projected).toMatchObject({
      type: 'tree.node.moved',
      parentId: 'node-root',
      position: 0,
    });
    const wire = JSON.stringify(projected);
    expect(wire).not.toContain('node-hidden');
    expect(wire).not.toContain('"position":9');
  });

  it('turns an event for a node the caller cannot see into a generic change', () => {
    const projected = projectTreeEvent(
      MOVED,
      snapshot([{id: 'node-root', parentId: null, position: 0}]),
    );

    expect(projected).toEqual({
      type: 'tree.changed',
      treeVersion: 12,
      at: MOVED.at,
    });
    expect(JSON.stringify(projected)).not.toContain('node-visible');
  });

  it('uses the visible label for a rename', () => {
    const projected = projectTreeEvent(
      {
        type: 'tree.node.renamed',
        treeVersion: 12,
        nodeId: 'node-visible',
        label: 'Hidden old label',
        at: MOVED.at,
      },
      snapshot([
        {id: 'node-root', parentId: null, position: 0},
        {id: 'node-visible', parentId: 'node-root', position: 0},
      ]),
    );

    expect(projected).toMatchObject({
      type: 'tree.node.renamed',
      label: 'label-node-visible',
    });
    expect(JSON.stringify(projected)).not.toContain('Hidden old label');
  });
});

describe('filterTreeEvent', () => {
  it('passes a visible node event through unchanged', () => {
    expect(filterTreeEvent(MOVED, new Set(['node-visible']))).toEqual(MOVED);
  });

  it('turns a hidden node event into a generic change', () => {
    expect(filterTreeEvent(MOVED, new Set(['node-other']))).toEqual({
      type: 'tree.changed',
      treeVersion: 12,
      at: '2026-12-08T10:00:00.000Z',
    });
  });

  it('passes a generic change through', () => {
    const change = treeChanged(13, '2026-12-08T10:01:00.000Z');
    expect(filterTreeEvent(change, new Set())).toEqual(change);
  });

  it('does not leak a hidden id through the serialized fallback', () => {
    const filtered = filterTreeEvent(MOVED, new Set());
    expect(JSON.stringify(filtered)).not.toContain('node-visible');
    expect(JSON.stringify(filtered)).not.toContain('node-root');
  });
});
