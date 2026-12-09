import {describe, expect, it} from 'vitest';

import type {BlockProjection} from '../templates/types.js';
import {sectionDigest, type SectionDigestInput} from './section-digest.js';

function projection(overrides: Partial<BlockProjection> = {}): BlockProjection {
  return {
    blockId: 'live-block-1',
    type: 'paragraph',
    attrs: {},
    text: 'Summary text',
    format: ['bold'],
    inline: [{type: 'text', text: 'Summary text', format: ['bold']}],
    listItems: null,
    table: null,
    assets: [],
    anchors: [],
    ...overrides,
  };
}

function digestInput(): SectionDigestInput {
  return {
    label: 'Overview',
    workflow: {id: 'flowdoc/single-review', version: 1},
    blocks: [
      {
        blockKey: 'summary',
        ordinal: 0,
        required: true,
        readonly: false,
        locked: false,
      },
    ],
    content: [projection()],
  };
}

describe('sectionDigest', () => {
  it('changes when content, a block row, a lock, or the label changes', () => {
    const base = digestInput();
    expect(sectionDigest(base)).toBe(sectionDigest(structuredClone(base)));
    expect(sectionDigest({...base, label: 'Renamed'})).not.toBe(
      sectionDigest(base),
    );
    expect(
      sectionDigest({
        ...base,
        blocks: [{...base.blocks[0]!, locked: true}],
      }),
    ).not.toBe(sectionDigest(base));
    expect(
      sectionDigest({...base, content: [{...base.content[0]!, text: 'changed'}]}),
    ).not.toBe(sectionDigest(base));
  });

  it('is stable under reproducible canonicalization', () => {
    const rewritten = JSON.parse(JSON.stringify(digestInput())) as ReturnType<
      typeof digestInput
    >;
    expect(sectionDigest(rewritten)).toBe(sectionDigest(digestInput()));
  });

  it('excludes the live block id so a re-keyed block keeps its digest', () => {
    const base = digestInput();
    expect(
      sectionDigest({
        ...base,
        content: [{...base.content[0]!, blockId: 'a-different-live-id'}],
      }),
    ).toBe(sectionDigest(base));
  });

  it('binds the projected inline, list, and table representation', () => {
    const base = digestInput();
    expect(
      sectionDigest({
        ...base,
        content: [
          {
            ...base.content[0]!,
            table: {columns: ['Item'], rows: [['A']]},
          },
        ],
      }),
    ).not.toBe(sectionDigest(base));
    expect(
      sectionDigest({
        ...base,
        content: [
          {
            ...base.content[0]!,
            listItems: [{depth: 0, indent: 0, checked: null, inline: []}],
          },
        ],
      }),
    ).not.toBe(sectionDigest(base));
  });

  it('changes when block ordinal, required, or readonly metadata changes', () => {
    const base = digestInput();
    for (const change of [
      {ordinal: 1},
      {required: false},
      {readonly: true},
    ] as const) {
      expect(
        sectionDigest({
          ...base,
          blocks: [{...base.blocks[0]!, ...change}],
        }),
      ).not.toBe(sectionDigest(base));
    }
  });

  it('binds the workflow identity, including its absence', () => {
    const base = digestInput();
    expect(
      sectionDigest({
        ...base,
        workflow: {id: 'flowdoc/single-review', version: 2},
      }),
    ).not.toBe(sectionDigest(base));
    expect(
      sectionDigest({
        ...base,
        workflow: {id: 'flowdoc/other-review', version: 1},
      }),
    ).not.toBe(sectionDigest(base));
    expect(sectionDigest({...base, workflow: null})).not.toBe(
      sectionDigest(base),
    );
  });
});
