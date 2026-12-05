import type {SerializedEditorState} from 'lexical';
import {describe, expect, it} from 'vitest';

import {blocksFromYState} from './markdown.js';
import {createInitialState, createYStateFromJSON, readStateAsJSON} from './seed.js';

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

describe('createYStateFromJSON', () => {
  it('round-trips the seeded state through JSON unchanged', () => {
    const first = readStateAsJSON(createInitialState());
    const second = readStateAsJSON(createYStateFromJSON(first));
    expect(second).toEqual(first);
  });

  it('preserves block ids and mark ids through the round trip', () => {
    const json = {
      root: {
        type: 'root',
        version: 1,
        format: '',
        indent: 0,
        direction: null,
        children: [
          {
            type: 'paragraph',
            version: 1,
            format: '',
            indent: 0,
            direction: null,
            textFormat: 0,
            textStyle: '',
            $: {blockId: 'blk_ab12', customFutureKey: 'keep-me'},
            children: [
              {
                type: 'text',
                version: 1,
                detail: 0,
                format: 0,
                mode: 'normal',
                style: '',
                text: 'Marked',
                $: {markIds: ['mark_cd34']},
              },
            ],
          },
        ],
      },
    } as unknown as SerializedEditorState;

    const back = readStateAsJSON(createYStateFromJSON(json));
    const paragraph = back.root.children[0] as unknown as {
      $?: unknown;
      children: Array<{$?: unknown}>;
    };
    expect(paragraph.$).toEqual({
      blockId: 'blk_ab12',
      customFutureKey: 'keep-me',
    });
    expect(paragraph.children[0]?.$).toEqual({markIds: ['mark_cd34']});
  });
});
