import {describe, expect, it} from 'vitest';

import {allBlockingChecksPass, evaluateChecks} from './checks.js';
import type {
  BlockProjection,
  TemplateBlockInstance,
  TemplateCheck,
  DocumentTemplateManifest,
} from './types.js';

function blockInstance(
  positionKey: string,
  blockId: string,
  overrides: Partial<TemplateBlockInstance> = {},
): TemplateBlockInstance {
  return {
    blockId,
    positionKey,
    blockType: 'paragraph',
    ordinal: 0,
    required: true,
    label: {en: positionKey},
    instructions: null,
    sectionKey: null,
    readonly: false,
    ...overrides,
  };
}

function blockProjection(
  blockId: string,
  overrides: Partial<BlockProjection> = {},
): BlockProjection {
  return {
    blockId,
    type: 'paragraph',
    attrs: {},
    text: '',
    format: [],
    table: null,
    assets: [],
    anchors: [],
    ...overrides,
  };
}

function check(overrides: Partial<TemplateCheck> & {id: string}): TemplateCheck {
  return {
    kind: 'block_present',
    block: 'purpose',
    message: `${overrides.id} failed`,
    ...overrides,
  } as TemplateCheck;
}

function manifest(checks: TemplateCheck[]): DocumentTemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'paragraph',
        label: {en: 'Purpose'},
        required: true,
      },
    ],
    checks,
  };
}

function run(
  checks: TemplateCheck[],
  instances: TemplateBlockInstance[],
  projections: BlockProjection[],
  documentManifest = manifest(checks),
) {
  return evaluateChecks(documentManifest, instances, projections);
}

const PURPOSE = blockInstance('purpose', 'block-purpose');

describe('evaluateChecks', () => {
  describe('block_present', () => {
    it('passes when the live block exists', () => {
      const results = run(
        [check({id: 'present', kind: 'block_present'})],
        [PURPOSE],
        [blockProjection('block-purpose', {text: 'Anything'})],
      );

      expect(results).toEqual([
        {
          id: 'present',
          kind: 'block_present',
          blockId: 'block-purpose',
          status: 'pass',
          message: 'present failed',
          severity: 'blocking',
          checkVersion: 1,
          details: {present: true},
          evaluatedAt: expect.any(String),
        },
      ]);
      expect(Number.isNaN(Date.parse(results[0]!.evaluatedAt))).toBe(false);
    });

    it('fails when the tracked block is missing from the live document', () => {
      const results = run(
        [check({id: 'present', kind: 'block_present'})],
        [PURPOSE],
        [],
      );

      expect(results[0]?.status).toBe('fail');
      expect(results[0]?.blockId).toBe('block-purpose');
    });

    it('is skipped when the document has no registry row for the check target', () => {
      const results = run(
        [check({id: 'present', kind: 'block_present'})],
        [],
        [blockProjection('block-purpose', {text: 'Anything'})],
      );

      expect(results[0]).toMatchObject({blockId: '', status: 'skipped'});
    });
  });

  describe('block_filled', () => {
    it('fails on empty and whitespace-only paragraphs', () => {
      const results = run(
        [
          check({id: 'empty', kind: 'block_filled'}),
          check({id: 'space', kind: 'block_filled'}),
        ],
        [PURPOSE],
        [blockProjection('block-purpose', {text: '  \n\t '})],
      );

      expect(results.map((result) => result.status)).toEqual(['fail', 'fail']);
    });

    it('passes on a paragraph with non-whitespace text', () => {
      const results = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [blockProjection('block-purpose', {text: 'A sentence'})],
      );

      expect(results[0]?.status).toBe('pass');
    });

    it('requires a table body row with a non-empty cell', () => {
      const headerOnly = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {columns: ['Risk', 'Owner'], rows: []},
          }),
        ],
      );
      const emptyCells = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Owner'],
              rows: [
                ['', '  '],
                ['', ''],
              ],
            },
          }),
        ],
      );
      const filled = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Owner'],
              rows: [
                ['', '  '],
                ['Vendor lock-in', ''],
              ],
            },
          }),
        ],
      );

      expect(headerOnly[0]?.status).toBe('fail');
      expect(emptyCells[0]?.status).toBe('fail');
      expect(filled[0]?.status).toBe('pass');
    });

    it('requires a list item', () => {
      const empty = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [blockProjection('block-purpose', {type: 'bulleted-list', text: ''})],
      );
      const filled = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'bulleted-list',
            text: 'First item\nSecond item',
          }),
        ],
      );

      expect(empty[0]?.status).toBe('fail');
      expect(filled[0]?.status).toBe('pass');
    });

    it('fails when the block is missing entirely', () => {
      const results = run(
        [check({id: 'filled', kind: 'block_filled'})],
        [PURPOSE],
        [],
      );

      expect(results[0]?.status).toBe('fail');
    });
  });

  describe('block_min_words', () => {
    it('fails when the text has fewer words than the minimum', () => {
      const results = run(
        [check({id: 'words', kind: 'block_min_words', min: 4})],
        [PURPOSE],
        [blockProjection('block-purpose', {text: 'Too few words'})],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('passes at the minimum and counts Unicode whitespace', () => {
      const results = run(
        [check({id: 'words', kind: 'block_min_words', min: 3})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            text: 'one\u00a0two\u2003three',
          }),
        ],
      );

      expect(results[0]?.status).toBe('pass');
    });

    it('counts table body cells and ignores the header row', () => {
      const results = run(
        [check({id: 'words', kind: 'block_min_words', min: 4})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            text: '',
            table: {
              columns: ['Risk', 'Owner'],
              rows: [['Vendor', 'lock-in risk'], ['Budget', 'overrun']],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('pass');
    });

    it('does not count header-only table words', () => {
      const results = run(
        [check({id: 'words', kind: 'block_min_words', min: 2})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            text: '',
            table: {columns: ['Risk', 'Owner'], rows: []},
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('fails when the block is missing entirely', () => {
      const results = run(
        [check({id: 'words', kind: 'block_min_words', min: 1})],
        [PURPOSE],
        [],
      );

      expect(results[0]?.status).toBe('fail');
    });
  });

  describe('table_min_rows', () => {
    it('fails when there are too few non-empty body rows', () => {
      const results = run(
        [check({id: 'rows', kind: 'table_min_rows', min: 2})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Owner'],
              rows: [['One', 'Ada'], ['', '  ']],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('fails on an empty table', () => {
      const results = run(
        [check({id: 'rows', kind: 'table_min_rows', min: 1})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {columns: ['Risk', 'Owner'], rows: []},
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('passes when enough body rows have content', () => {
      const results = run(
        [check({id: 'rows', kind: 'table_min_rows', min: 2})],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Owner'],
              rows: [['One', ''], ['Two', 'Grace']],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('pass');
    });

    it('fails when the live block is no longer a table', () => {
      const results = run(
        [check({id: 'rows', kind: 'table_min_rows', min: 1})],
        [PURPOSE],
        [blockProjection('block-purpose', {text: 'Not a table'})],
      );

      expect(results[0]?.status).toBe('fail');
    });
  });

  describe('table_required_cells', () => {
    const checkWithColumns = check({
      id: 'cells',
      kind: 'table_required_cells',
      columns: ['Mitigation', 'Owner'],
    });

    it('passes when every body row fills each named column', () => {
      const results = run(
        [checkWithColumns],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Mitigation', 'Owner'],
              rows: [
                ['Vendor lock-in', 'Multi-vendor', 'Ada'],
                ['Budget', 'Reserve', 'Grace'],
              ],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('pass');
    });

    it('fails when a named column is absent from the header', () => {
      const results = run(
        [checkWithColumns],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Owner'],
              rows: [['Vendor lock-in', 'Ada']],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('matches header labels case-sensitively', () => {
      const results = run(
        [checkWithColumns],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'mitigation', 'owner'],
              rows: [['Vendor lock-in', 'Multi-vendor', 'Ada']],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('fails when a body row leaves a required cell blank', () => {
      const results = run(
        [checkWithColumns],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Mitigation', 'Owner'],
              rows: [
                ['Vendor lock-in', 'Multi-vendor', 'Ada'],
                ['Budget', '', 'Grace'],
              ],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });

    it('fails on a header-only table with no body rows to verify', () => {
      const results = run(
        [checkWithColumns],
        [PURPOSE],
        [
          blockProjection('block-purpose', {
            type: 'table',
            table: {
              columns: ['Risk', 'Mitigation', 'Owner'],
              rows: [],
            },
          }),
        ],
      );

      expect(results[0]?.status).toBe('fail');
    });
  });

  it('preserves manifest order and defaults checks to blocking', () => {
    const results = run(
      [
        check({id: 'second', kind: 'block_filled'}),
        check({id: 'first', kind: 'block_present'}),
      ],
      [PURPOSE],
      [blockProjection('block-purpose', {text: 'Filled'})],
    );

    expect(results.map((result) => result.id)).toEqual(['second', 'first']);
    expect(results.map((result) => result.severity)).toEqual([
      'blocking',
      'blocking',
    ]);
  });

  it('stamps every result with its registry version, details, and evaluation time', () => {
    const results = run(
      [
        check({id: 'present', kind: 'block_present'}),
        check({id: 'words', kind: 'block_min_words', min: 3}),
      ],
      [PURPOSE],
      [blockProjection('block-purpose', {text: 'Two words'})],
    );

    expect(results.map((result) => result.checkVersion)).toEqual([1, 1]);
    expect(results[0]?.details).toEqual({present: true});
    expect(results[1]?.details).toEqual({min: 3, words: 2});
    for (const result of results) {
      expect(Number.isNaN(Date.parse(result.evaluatedAt))).toBe(false);
    }
  });

  it('treats an unknown kind as unknown, version 0, and blocking', () => {
    const unknown = {
      id: 'future',
      kind: 'future_check_kind',
      block: 'purpose',
      message: 'A check this server does not implement.',
    } as unknown as TemplateCheck;

    const results = run(
      [unknown],
      [PURPOSE],
      [blockProjection('block-purpose', {text: 'Filled'})],
    );

    expect(results[0]).toMatchObject({
      id: 'future',
      kind: 'future_check_kind',
      status: 'unknown',
      checkVersion: 0,
      severity: 'blocking',
    });
    expect(allBlockingChecksPass(results)).toBe(false);
  });

  it('treats an advisory unknown kind as blocking', () => {
    const unknown = {
      id: 'future-advisory',
      kind: 'future_check_kind',
      block: 'purpose',
      message: 'An advisory rule this server does not implement.',
      severity: 'advisory',
    } as unknown as TemplateCheck;

    const results = run(
      [unknown],
      [PURPOSE],
      [blockProjection('block-purpose', {text: 'Filled'})],
    );

    expect(results[0]).toMatchObject({
      status: 'unknown',
      checkVersion: 0,
      severity: 'blocking',
    });
    expect(allBlockingChecksPass(results)).toBe(false);
  });

  describe('allBlockingChecksPass', () => {
    it('ignores advisory failures and fails on blocking failures', () => {      const results = run(
        [
          check({id: 'advisory', kind: 'block_filled', severity: 'advisory'}),
          check({id: 'blocking', kind: 'block_present'}),
        ],
        [PURPOSE],
        [],
      );

      expect(results.map((result) => result.status)).toEqual(['fail', 'fail']);
      expect(allBlockingChecksPass(results)).toBe(false);

      const onlyAdvisory = run(
        [check({id: 'advisory', kind: 'block_filled', severity: 'advisory'})],
        [PURPOSE],
        [],
      );
      expect(onlyAdvisory[0]?.status).toBe('fail');
      expect(allBlockingChecksPass(onlyAdvisory)).toBe(true);
    });

    it('requires blocking checks to pass, not merely be non-failing', () => {
      const skipped = run(
        [check({id: 'skipped', kind: 'block_present'})],
        [],
        [],
      );

      expect(skipped[0]?.status).toBe('skipped');
      expect(allBlockingChecksPass(skipped)).toBe(false);
    });
  });
});
