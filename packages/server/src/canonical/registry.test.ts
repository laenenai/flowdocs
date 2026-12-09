import {describe, expect, it} from 'vitest';

import {createHeadlessEditor} from '../editor.js';
import {assertCanonicalRegistryComplete} from './registry.js';

describe('canonical registry', () => {
  it('has a handler or an explicit ignore for every node the headless editor registers', () => {
    expect(() =>
      assertCanonicalRegistryComplete(createHeadlessEditor()),
    ).not.toThrow();
  });
});
