import {describe, expect, it} from 'vitest';

import type {Capability} from '../auth-types.js';
import {
  documentCapabilityToTreeCapability,
  TreeForbidden,
} from './content-access.js';

describe('tree content capability mapping', () => {
  it.each([
    ['read', 'read'],
    ['comment', 'comment'],
    ['write', 'edit'],
    ['review', 'review'],
    ['owner', 'manage_tree'],
  ] as const)('maps independent document %s to tree %s', (document, tree) => {
    expect(documentCapabilityToTreeCapability(document as Capability)).toBe(tree);
  });

  it('fails closed for an unknown capability', () => {
    expect(() => documentCapabilityToTreeCapability('admin' as Capability)).toThrow(
      TreeForbidden,
    );
  });
});
