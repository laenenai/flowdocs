import {describe, expect, it} from 'vitest';

import {blocksFromYState} from './markdown.js';
import {createInitialState, readStateAsJSON} from './seed.js';

describe('createInitialState', () => {
  it('contains exactly one empty paragraph', () => {
    const json = readStateAsJSON(createInitialState());
    expect(json.root.children).toHaveLength(1);
    expect(json.root.children[0]?.type).toBe('paragraph');
  });

  it('assigns a stable block id', () => {
    const blocks = blocksFromYState(createInitialState());
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.id).toMatch(/^[A-Za-z0-9_-]{4,64}$/);
  });
});
