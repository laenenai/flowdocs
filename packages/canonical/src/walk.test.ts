import {describe, expect, it} from 'vitest';

import type {CanonicalDocument} from './types.js';
import {canonicalBlockIds, walkCanonicalBlocks} from './walk.js';

const document: CanonicalDocument = {
  schemaVersion: 1,
  blocks: [
    {
      id: 'list',
      type: 'bulleted-list',
      attrs: {},
      children: [
        {
          id: 'item-1',
          type: 'list-item',
          attrs: {},
          content: [{type: 'text', text: 'one'}],
          children: [
            {
              id: 'nested',
              type: 'numbered-list',
              attrs: {},
              children: [],
            },
          ],
        },
      ],
    },
    {id: 'after', type: 'paragraph', attrs: {}},
  ],
};

describe('walkCanonicalBlocks', () => {
  it('walks pre-order and keeps each parent', () => {
    expect(
      [...walkCanonicalBlocks(document)].map(({block, parent}) => ({
        id: block.id,
        parent: parent?.id ?? null,
      })),
    ).toEqual([
      {id: 'list', parent: null},
      {id: 'item-1', parent: 'list'},
      {id: 'nested', parent: 'item-1'},
      {id: 'after', parent: null},
    ]);
  });

  it('collects ids in document order', () => {
    expect(canonicalBlockIds(document)).toEqual([
      'list',
      'item-1',
      'nested',
      'after',
    ]);
  });
});
