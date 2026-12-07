import {describe, expect, it} from 'vitest';

import {filterTreeEvent, treeChanged} from './events.js';
import type {TreeEvent} from './types.js';

const MOVED: TreeEvent = {
  type: 'tree.node.moved',
  treeVersion: 12,
  nodeId: 'node-visible',
  parentId: 'node-root',
  position: 2,
  at: '2026-12-08T10:00:00.000Z',
};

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
