import {describe, expect, it} from 'vitest';

import {parseManifestBlocks, parseManifestChecks} from './block-manifest.js';
import {parseTreeTemplateManifest} from './tree-manifest.js';
import {TemplateValidationError} from './types.js';

function errorOf(run: () => unknown): TemplateValidationError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    return error as TemplateValidationError;
  }
  throw new Error('expected validation to fail');
}

function blocks(value: unknown[], path = '$.blocks'): ReturnType<typeof parseManifestBlocks> {
  return parseManifestBlocks(value, path);
}

const LABEL = {en: 'Label'};

describe('manifest blocks', () => {
  it('parses every block type and table columns in order', () => {
    const parsed = blocks([
      {key: 'heading', type: 'heading', level: 2, label: LABEL, required: true, instructions: LABEL},
      {key: 'paragraph', type: 'paragraph', label: LABEL, required: false},
      {key: 'bullets', type: 'bulleted-list', label: LABEL, required: false, initialItems: ['One']},
      {key: 'numbers', type: 'numbered-list', label: LABEL, required: false},
      {
        key: 'table',
        type: 'table',
        label: LABEL,
        required: true,
        instructions: LABEL,
        table: {columns: ['Item', 'Owner'], initialRows: [['A', 'B'], ['', '']]},
      },
    ]);
    expect(parsed.map((block) => block.type)).toEqual([
      'heading',
      'paragraph',
      'bulleted-list',
      'numbered-list',
      'table',
    ]);
    expect(parsed[4]?.table).toEqual({
      columns: ['Item', 'Owner'],
      initialRows: [['A', 'B'], ['', '']],
    });
  });

  it('rejects duplicate block keys at the authored path', () => {
    const error = errorOf(() =>
      blocks([
        {key: 'same', type: 'paragraph', label: LABEL, required: false},
        {key: 'same', type: 'paragraph', label: LABEL, required: false},
      ]),
    );
    expect(error.path).toBe('$.blocks[1].key');
    expect(error.message).toMatch(/duplicate block key/);
  });

  it('requires table.columns and validates row width with the authored path', () => {
    expect(
      errorOf(() =>
        blocks([{key: 'table', type: 'table', label: LABEL, required: false}]),
      ).path,
    ).toBe('$.blocks[0].table.columns');

    expect(
      errorOf(() =>
        blocks([
          {
            key: 'table',
            type: 'table',
            label: LABEL,
            required: false,
            table: {columns: ['A', 'B'], initialRows: [['only-one']]},
          },
        ]),
      ).path,
    ).toBe('$.blocks[0].table.initialRows[0]');
  });

  it('enforces label and instruction byte limits', () => {
    expect(
      blocks([
        {key: 'label', type: 'paragraph', label: {en: 'é'.repeat(128)}, required: false},
      ]),
    ).toHaveLength(1);
    expect(
      errorOf(() =>
        blocks([
          {key: 'label', type: 'paragraph', label: {en: 'é'.repeat(129)}, required: false},
        ]),
      ).path,
    ).toBe('$.blocks[0].label.en');

    expect(
      blocks([
        {
          key: 'instructions',
          type: 'paragraph',
          label: LABEL,
          required: true,
          instructions: {en: 'é'.repeat(2048)},
        },
      ]),
    ).toHaveLength(1);
    expect(
      errorOf(() =>
        blocks([
          {
            key: 'instructions',
            type: 'paragraph',
            label: LABEL,
            required: true,
            instructions: {en: 'é'.repeat(2049)},
          },
        ]),
      ).path,
    ).toBe('$.blocks[0].instructions.en');
  });

  it('rejects an oversized normalized manifest through the tree parser', () => {
    const manifest = {
      schema: 1,
      kind: 'tree',
      id: 'acme/size',
      version: '1.0.0',
      defaultLocale: 'en',
      label: LABEL,
      acl: {
        owner: {
          label: LABEL,
          capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
        },
      },
      authoring: {
        presence: 'optional',
        removal: 'subtree',
        addChildren: 'any',
        minChildren: 0,
        maxChildren: null,
        renamable: true,
        movable: {reorder: true, reparent: true},
      },
      sectionTypes: {
        section: {
          label: LABEL,
          content: {kind: 'document'},
          blocks: [
            {
              key: 'summary',
              type: 'paragraph',
              label: LABEL,
              required: true,
              instructions: {en: 'é'.repeat(2048)},
            },
          ],
          checks: [],
          review: 'none',
        },
      },
      tree: {
        root: {
          key: 'root',
          type: 'section',
          label: LABEL,
          authoring: {
            presence: 'required',
            removal: 'forbid',
            addChildren: 'any',
            minChildren: 0,
            maxChildren: null,
            renamable: true,
            movable: {reorder: false, reparent: false},
          },
          children: [],
        },
      },
    };
    const padded = structuredClone(manifest);
    padded.sectionTypes.section.blocks[0]!.instructions = {en: 'x'.repeat(4096)};
    padded.sectionTypes.section.blocks = Array.from({length: 64}, (_, index) => ({
      key: `summary-${index}`,
      type: 'paragraph',
      label: LABEL,
      required: true,
      instructions: {en: 'x'.repeat(4096)},
    }));
    expect(
      errorOf(() => parseTreeTemplateManifest(padded)).path,
    ).toBe('$');
  });
});

describe('manifest checks', () => {
  const blockKeys = new Set(['title', 'body', 'items']);

  it('parses all five check kinds with their required fields', () => {
    const checks = parseManifestChecks(
      [
        {id: 'present', kind: 'block_present', block: 'title', message: 'Title present'},
        {id: 'filled', kind: 'block_filled', block: 'body', message: 'Body filled', severity: 'advisory'},
        {id: 'words', kind: 'block_min_words', block: 'body', min: 10, message: 'Ten words'},
        {id: 'rows', kind: 'table_min_rows', block: 'items', min: 1, message: 'One row'},
        {
          id: 'cells',
          kind: 'table_required_cells',
          block: 'items',
          columns: ['Owner'],
          message: 'Owner required',
        },
      ],
      '$.checks',
      blockKeys,
    );
    expect(checks.map((check) => check.kind)).toEqual([
      'block_present',
      'block_filled',
      'block_min_words',
      'table_min_rows',
      'table_required_cells',
    ]);
    expect(checks[1]?.severity).toBe('advisory');
    expect(checks[2]?.min).toBe(10);
    expect(checks[4]?.columns).toEqual(['Owner']);
  });

  it('rejects an unknown check kind at the authored path', () => {
    const error = errorOf(() =>
      parseManifestChecks(
        [{id: 'bad', kind: 'word_count', block: 'body', message: 'Bad'}],
        '$.sectionTypes.overview.checks',
        blockKeys,
      ),
    );
    expect(error.path).toBe('$.sectionTypes.overview.checks[0].kind');
    expect(error.message).toMatch(/unsupported check kind/);
  });

  it('rejects checks for unknown block keys', () => {
    const error = errorOf(() =>
      parseManifestChecks(
        [{id: 'missing', kind: 'block_filled', block: 'missing', message: 'Missing'}],
        '$.sectionTypes.overview.checks',
        blockKeys,
      ),
    );
    expect(error.path).toBe('$.sectionTypes.overview.checks[0].block');
    expect(error.message).toMatch(/unknown block key/);
  });

  it('rejects duplicate check ids and invalid min/columns fields', () => {
    expect(
      errorOf(() =>
        parseManifestChecks(
          [
            {id: 'same', kind: 'block_present', block: 'title', message: 'One'},
            {id: 'same', kind: 'block_present', block: 'title', message: 'Two'},
          ],
          '$.checks',
          blockKeys,
        ),
      ).path,
    ).toBe('$.checks[1].id');
    expect(
      errorOf(() =>
        parseManifestChecks(
          [{id: 'words', kind: 'block_min_words', block: 'body', message: 'Words'}],
          '$.checks',
          blockKeys,
        ),
      ).path,
    ).toBe('$.checks[0].min');
    expect(
      errorOf(() =>
        parseManifestChecks(
          [{id: 'cells', kind: 'table_required_cells', block: 'items', message: 'Cells'}],
          '$.checks',
          blockKeys,
        ),
      ).path,
    ).toBe('$.checks[0].columns');
  });
});
