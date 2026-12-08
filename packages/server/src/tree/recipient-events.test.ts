import {describe, expect, it} from 'vitest';

import {
  issueOpaqueSubscriptionCursor,
  parseOpaqueSubscriptionCursor,
  toRecipientTreeSnapshot,
} from './recipient-events.js';
import type {ScopedTreeSnapshot, TreeWideTreeSnapshot} from './types.js';

describe('opaque recipient cursors', () => {
  it('is recipient-bound, expiring, and does not expose the global sequence', () => {
    const expiresAt = Date.now() + 60_000;
    const cursor = issueOpaqueSubscriptionCursor({
      subscriptionId: 'viewer:tree-a', eventSeq: 987654, expiresAt,
    });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain('987654');
    expect(cursor).not.toContain('viewer:tree-a');
    expect(parseOpaqueSubscriptionCursor(cursor, {
      subscriptionId: 'viewer:tree-a', now: Date.now(),
    })).toEqual({eventSeq: 987654, expiresAt});
    expect(parseOpaqueSubscriptionCursor(cursor, {
      subscriptionId: 'other:tree-a', now: Date.now(),
    })).toBeNull();
    expect(parseOpaqueSubscriptionCursor(cursor, {
      subscriptionId: 'viewer:tree-a', now: expiresAt,
    })).toBeNull();
    expect(parseOpaqueSubscriptionCursor('unknown', {
      subscriptionId: 'viewer:tree-a', now: Date.now(),
    })).toBeNull();
  });

  it('does not replay a cursor from an expired subscription', () => {
    const expiresAt = Date.now() - 1;
    const cursor = issueOpaqueSubscriptionCursor({
      subscriptionId: 'viewer:tree-a', eventSeq: 9, expiresAt,
    });
    expect(parseOpaqueSubscriptionCursor(cursor, {
      subscriptionId: 'viewer:tree-a', now: Date.now(),
    })).toBeNull();
  });
});

describe('recipient snapshots', () => {
  it('keeps only the scoped target and never a global version or parent map', () => {
    const scoped: ScopedTreeSnapshot = {
      scope: 'section', documentId: 'tree-a', rootId: null,
      nodes: [{id: 'node-a', kind: 'section', label: 'Visible', contentDocumentId: 'content-a'}],
    };
    const projected = toRecipientTreeSnapshot(scoped, {
      role: 'viewer', scope: 'section',
      binding: {nodeId: 'node-a', documentId: 'content-a'},
    });
    expect(projected).toEqual({
      scope: 'section', target: {treeId: 'tree-a', nodeId: 'node-a', documentId: 'content-a'},
      rootId: null,
      nodes: scoped.nodes,
    });
    expect(JSON.stringify(projected)).not.toMatch(/treeVersion|parentId|policy|acl/);
  });

  it('suppresses treewide versions for non-owner snapshots', () => {
    const wide: TreeWideTreeSnapshot = {
      documentId: 'tree-a', treeVersion: 123456, rootId: 'root', nodes: [],
    };
    const projected = toRecipientTreeSnapshot(wide, {role: 'viewer'});
    expect(projected).toEqual({target: {treeId: 'tree-a'}, rootId: 'root', nodes: []});
    expect(JSON.stringify(projected)).not.toContain('123456');
  });
});
