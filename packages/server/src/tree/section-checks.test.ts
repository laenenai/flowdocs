import {describe, expect, it} from 'vitest';

import type {BlockProjection, TemplateCheck} from '../templates/types.js';
import type {SectionSeedBlock} from './section-content.js';
import {allBlockingChecksPass, evaluateSectionChecks} from './section-checks.js';

function block(
  key: string,
  blockId: string,
  overrides: Partial<SectionSeedBlock> = {},
): SectionSeedBlock {
  return {
    blockId,
    blockKey: key,
    blockType: 'paragraph',
    ordinal: 0,
    label: {en: key},
    instructions: null,
    required: true,
    readonly: false,
    locked: false,
    ...overrides,
  };
}

function projection(
  blockId: string,
  overrides: Partial<BlockProjection> = {},
): BlockProjection {
  return {
    blockId,
    type: 'paragraph',
    attrs: {},
    text: 'three words here',
    format: [],
    inline: [{type: 'text', text: 'three words here', format: []}],
    listItems: null,
    table: null,
    assets: [],
    anchors: [],
    ...overrides,
  };
}

function check(overrides: Partial<TemplateCheck> & {kind: TemplateCheck['kind']}): TemplateCheck {
  return {
    id: 'check-1',
    block: 'summary',
    message: 'The summary must be filled in.',
    ...overrides,
    kind: overrides.kind,
  };
}

function evaluate(
  checks: TemplateCheck[],
  blocks: SectionSeedBlock[],
  projections: BlockProjection[],
): ReturnType<typeof evaluateSectionChecks> {
  return evaluateSectionChecks({
    checks,
    blocks,
    projections: new Map(projections.map((entry) => [entry.blockId, entry])),
  });
}

describe('evaluateSectionChecks', () => {
  it('evaluates block_present and block_filled against the live projection', () => {
    const blocks = [block('summary', 'block-1')];
    const present = evaluate(
      [check({kind: 'block_present'}), check({id: 'check-2', kind: 'block_filled'})],
      blocks,
      [projection('block-1')],
    );
    expect(present.map((result) => result.status)).toEqual(['pass', 'pass']);
    expect(present.map((result) => result.blockId)).toEqual(['block-1', 'block-1']);

    const empty = evaluate(
      [check({kind: 'block_filled'})],
      blocks,
      [projection('block-1', {text: '   ', inline: []})],
    );
    expect(empty[0]?.status).toBe('fail');
  });

  it('evaluates block_min_words over the projected text', () => {
    const blocks = [block('summary', 'block-1')];
    expect(
      evaluate(
        [check({kind: 'block_min_words', min: 3})],
        blocks,
        [projection('block-1')],
      )[0]?.status,
    ).toBe('pass');
    expect(
      evaluate(
        [check({kind: 'block_min_words', min: 4})],
        blocks,
        [projection('block-1')],
      )[0]?.status,
    ).toBe('fail');
  });

  it('evaluates table_min_rows over non-empty body rows', () => {
    const blocks = [block('items', 'block-1', {blockType: 'table'})];
    const table = projection('block-1', {
      type: 'table',
      text: '',
      inline: [],
      table: {columns: ['Item', 'Owner'], rows: [['Crate', 'Ada']]},
    });
    expect(
      evaluate(
        [check({kind: 'table_min_rows', block: 'items', min: 1})],
        blocks,
        [table],
      )[0]?.status,
    ).toBe('pass');
    expect(
      evaluate(
        [check({kind: 'table_min_rows', block: 'items', min: 2})],
        blocks,
        [table],
      )[0]?.status,
    ).toBe('fail');
  });

  it('evaluates table_required_cells against the declared columns', () => {
    const blocks = [block('items', 'block-1', {blockType: 'table'})];
    const complete = projection('block-1', {
      type: 'table',
      text: '',
      inline: [],
      table: {columns: ['Item', 'Owner'], rows: [['Crate', 'Ada']]},
    });
    const missingCell = projection('block-1', {
      type: 'table',
      text: '',
      inline: [],
      table: {columns: ['Item', 'Owner'], rows: [['Crate', '']]},
    });
    const checkDef = check({
      kind: 'table_required_cells',
      block: 'items',
      columns: ['Item', 'Owner'],
    });
    expect(evaluate([checkDef], blocks, [complete])[0]?.status).toBe('pass');
    expect(evaluate([checkDef], blocks, [missingCell])[0]?.status).toBe('fail');
  });

  it('makes a blocking failure fail allBlockingChecksPass and an advisory failure pass', () => {
    const blocks = [block('summary', 'block-1')];
    const empty = [projection('block-1', {text: '', inline: []})];
    const blocking = evaluate(
      [check({kind: 'block_filled', severity: 'blocking'})],
      blocks,
      empty,
    );
    expect(allBlockingChecksPass(blocking)).toBe(false);
    const advisory = evaluate(
      [check({kind: 'block_filled', severity: 'advisory'})],
      blocks,
      empty,
    );
    expect(allBlockingChecksPass(advisory)).toBe(true);
  });

  it('fails closed with the manifest message for a missing block key', () => {
    const results = evaluate(
      [check({kind: 'block_filled', block: 'missing', message: 'Add the missing block.'})],
      [block('summary', 'block-1')],
      [projection('block-1')],
    );
    expect(results[0]).toMatchObject({
      status: 'fail',
      blockId: '',
      message: 'Add the missing block.',
      severity: 'blocking',
    });
    expect(allBlockingChecksPass(results)).toBe(false);
  });

  it('reports an unsupported check kind as unknown and blocking', () => {
    const results = evaluate(
      [{...check({kind: 'block_filled'}), kind: 'future_check' as TemplateCheck['kind']}],
      [block('summary', 'block-1')],
      [projection('block-1')],
    );
    expect(results[0]).toMatchObject({
      status: 'unknown',
      severity: 'blocking',
      checkVersion: 0,
    });
    expect(results[0]?.message).toMatch(/Unsupported check kind/);
    expect(allBlockingChecksPass(results)).toBe(false);
  });

  it('keeps manifest order and check versioning', () => {
    const results = evaluate(
      [
        check({id: 'a', kind: 'block_present'}),
        check({id: 'b', kind: 'block_filled'}),
      ],
      [block('summary', 'block-1')],
      [projection('block-1')],
    );
    expect(results.map((result) => result.id)).toEqual(['a', 'b']);
    expect(results.map((result) => result.checkVersion)).toEqual([1, 1]);
  });
});
