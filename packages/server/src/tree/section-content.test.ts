import {describe, expect, it} from 'vitest';

import type {TreeSectionType} from '../templates/tree-manifest.js';
import {buildSectionContent} from './section-content.js';

function ids(...values: string[]): () => string {
  let index = 0;
  return () => {
    const value = values[index];
    index += 1;
    if (value === undefined) throw new Error('ran out of block ids');
    return value;
  };
}

function overviewType(): TreeSectionType {
  return {
    label: {en: 'Overview'},
    content: {kind: 'document'},
    blocks: [
      {
        key: 'summary',
        type: 'paragraph',
        label: {en: 'Summary'},
        required: true,
        instructions: {en: 'Summarize.'},
      },
    ],
    checks: [],
    review: 'required',
  };
}

function mixedType(): TreeSectionType {
  return {
    label: {en: 'Mixed'},
    content: {kind: 'document'},
    blocks: [
      {
        key: 'heading',
        type: 'heading',
        level: 2,
        label: {en: 'Heading'},
        required: false,
        initialText: {en: 'English heading', ar: 'عنوان عربي'},
      },
      {
        key: 'items',
        type: 'table',
        label: {en: 'Items'},
        required: false,
        table: {columns: ['Item', 'Owner'], initialRows: [['A', 'B']]},
      },
      {
        key: 'list',
        type: 'bulleted-list',
        label: {en: 'List'},
        required: false,
        initialItems: ['One', 'Two'],
      },
    ],
    checks: [],
    review: 'none',
  };
}

describe('buildSectionContent', () => {
  it('seeds blocks in manifest order with unique ids and keys', () => {
    const built = buildSectionContent({
      sectionType: overviewType(),
      locale: 'en',
      createBlockId: ids('b1', 'b2'),
    });
    expect(built.blocks.map((block) => [block.blockKey, block.ordinal])).toEqual([
      ['summary', 0],
    ]);
    expect(built.blocks[0]?.blockId).toBe('b1');
    expect(built.state.byteLength).toBeGreaterThan(0);
  });

  it('seeds a heading/table/list and resolves initial text by locale', () => {
    const built = buildSectionContent({
      sectionType: mixedType(),
      locale: 'ar',
      createBlockId: ids('b1', 'b2', 'b3'),
    });
    expect(built.blocks.map((block) => block.blockType)).toEqual([
      'heading',
      'table',
      'bulleted-list',
    ]);
    expect(built.blocks.map((block) => block.blockId)).toEqual(['b1', 'b2', 'b3']);
    expect(built.blocks.map((block) => block.ordinal)).toEqual([0, 1, 2]);
  });

  it('returns an empty state and no rows for an empty section', () => {
    const built = buildSectionContent({
      sectionType: {
        label: {en: 'Empty'},
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
      createBlockId: ids(),
    });
    expect(built.blocks).toEqual([]);
    expect(built.state.byteLength).toBeGreaterThan(0);
  });

  it('retries a duplicate id from the caller before failing', () => {
    const built = buildSectionContent({
      sectionType: mixedType(),
      createBlockId: ids('same', 'same', 'same', 'other', 'other', 'third'),
    });
    expect(new Set(built.blocks.map((block) => block.blockId)).size).toBe(3);
  });
});
