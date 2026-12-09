import {describe, expect, it} from 'vitest';

import type {TreeSnapshotState, SnapshotNode} from './snapshot.js';
import {summarizeTreeVersion} from './history.js';
import type {TreeEvent} from './types.js';

const AUTHORING = {
  presence: 'optional' as const,
  removal: 'subtree' as const,
  addChildren: 'any' as const,
  minChildren: 0,
  maxChildren: null,
  renamable: true,
  movable: {reorder: true, reparent: true},
};

function node(
  overrides: Partial<SnapshotNode> & Pick<SnapshotNode, 'id'>,
): SnapshotNode {
  return {
    parentId: 'root',
    position: 0,
    kind: 'section',
    label: overrides.id,
    contentDocumentId: `content-${overrides.id}`,
    content: {kind: 'document'},
    placementKey: null,
    sectionTypeKey: 'document',
    blocks: [],
    authoring: AUTHORING,
    acl: {},
    ...overrides,
  };
}

function snapshotWith(
  nodes: Array<Partial<SnapshotNode> & Pick<SnapshotNode, 'id'>>,
): TreeSnapshotState {
  return {
    kind: 'tree-snapshot',
    version: 1,
    rootId: 'root',
    template: {id: 'test/tree', version: '1.0.0', manifestHash: 'hash'},
    nodes: [
      node({
        id: 'root',
        parentId: null,
        position: 0,
        label: 'Agreement',
        contentDocumentId: 'content-root',
      }),
      ...nodes.map((entry, index) => node({...entry, position: index})),
    ],
  };
}

/** Root plus one child `n1` labelled `Legal`. */
const legalSnapshot = snapshotWith([{id: 'n1', label: 'Legal'}]);

function event(overrides: Partial<TreeEvent> & Pick<TreeEvent, 'type'>): TreeEvent {
  return {treeVersion: 7, at: '2026-12-08T00:00:00.000Z', ...overrides};
}

function summarize(input: {
  source?: 'mutation' | 'restore';
  eventType?: TreeEvent['type'] | null;
  payload?: TreeEvent | null;
  snapshot?: TreeSnapshotState;
}): string {
  return summarizeTreeVersion({
    source: input.source ?? 'mutation',
    eventType: input.eventType ?? null,
    payload: input.payload ?? null,
    snapshot: input.snapshot ?? legalSnapshot,
  });
}

describe('summarizeTreeVersion', () => {
  it('describes a restore by its source version', () => {
    expect(
      summarize({
        source: 'restore',
        eventType: 'tree.restored',
        payload: event({type: 'tree.restored', restoredFrom: 41}),
      }),
    ).toBe('Restored structure from version 41');
  });

  it('labels a move from the target snapshot', () => {
    expect(
      summarize({
        eventType: 'tree.node.moved',
        payload: event({type: 'tree.node.moved', nodeId: 'n1'}),
      }),
    ).toBe('Moved “Legal”');
  });

  it('describes every node event type', () => {
    expect(
      summarize({
        eventType: 'tree.node.created',
        payload: event({type: 'tree.node.created', nodeId: 'n1'}),
      }),
    ).toBe('Added “Legal”');
    expect(
      summarize({
        eventType: 'tree.node.renamed',
        payload: event({type: 'tree.node.renamed', nodeId: 'n1', label: 'Counsel'}),
      }),
    ).toBe('Renamed “Counsel” to “Legal”');
    expect(
      summarize({
        // The deleted node is gone from the target snapshot, so the label
        // comes from the event payload.
        eventType: 'tree.node.deleted',
        payload: event({type: 'tree.node.deleted', nodeId: 'n1', label: 'Legal'}),
        snapshot: snapshotWith([]),
      }),
    ).toBe('Removed “Legal”');
    expect(
      summarize({
        eventType: 'tree.node.visibility',
        payload: event({type: 'tree.node.visibility', nodeId: 'n1'}),
      }),
    ).toBe('Changed visibility of “Legal”');
    expect(
      summarize({
        eventType: 'tree.node.acl',
        payload: event({type: 'tree.node.acl', nodeId: 'n1'}),
      }),
    ).toBe('Changed permissions of “Legal”');
  });

  it('falls back to “A section” when the node is not in the snapshot', () => {
    expect(
      summarize({
        eventType: 'tree.node.moved',
        payload: event({type: 'tree.node.moved', nodeId: 'gone'}),
      }),
    ).toBe('Moved “A section”');
  });

  it('describes unknown and missing events generically', () => {
    expect(
      summarize({
        eventType: 'tree.changed',
        payload: event({type: 'tree.changed'}),
      }),
    ).toBe('Changed the tree');
    expect(
      summarize({source: 'mutation', eventType: null, payload: null}),
    ).toBe('Changed the tree');
  });
});
