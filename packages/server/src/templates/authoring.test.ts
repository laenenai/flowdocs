import {describe, expect, it} from 'vitest';

import {loadTemplateSource} from './authoring.js';
import {TemplateValidationError} from './types.js';
import {
  canonicalJson,
  parseTemplateManifest,
  templateManifestHash,
} from './validate.js';

/**
 * The raw schema-2 fixture, in the same shape as `validate.test.ts`. YAML
 * authoring must produce this exact object once parsed, so the canonical
 * manifest and hash are identical to the JSON path.
 */
function yamlFixtureObject(): unknown {
  return {
    schema: 2,
    id: 'vendor-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Vendor policy'},
    instructions: {en: 'Complete every required section before submitting.'},
    workflow: {id: 'flowdoc/single-review', version: 1},
    sections: [
      {
        key: 'finance',
        label: {en: 'Finance'},
        instructions: {en: 'Budget, assumptions, and financial risks.'},
        lockOverrideRoles: ['finance-reviewer'],
      },
      {
        key: 'legal',
        label: {en: 'Legal'},
        instructions: {en: 'Jurisdiction, obligations, and approvals.'},
      },
    ],
    acl: {
      'finance-reviewer': {
        label: {en: 'Finance reviewer'},
        sections: {finance: ['edit', 'review']},
      },
      'legal-person': {
        label: {en: 'Legal counsel'},
        sections: {finance: ['read'], legal: ['edit', 'review']},
      },
    },
    blocks: [
      {
        key: 'budget',
        section: 'finance',
        type: 'table',
        required: true,
        readonly: true,
        label: {en: 'Budget'},
        instructions: {en: 'One row per cost centre.'},
        table: {
          columns: ['Cost centre', 'Amount', 'Owner'],
          initialRows: [
            ['Platform', '120000', 'Finance'],
            ['Security', '80000', 'CISO'],
            ['Legal', '40000', 'Counsel'],
          ],
        },
      },
      {
        key: 'assumptions',
        section: 'finance',
        type: 'paragraph',
        required: false,
        label: {en: 'Assumptions'},
        instructions: {en: 'Optional modelling notes.'},
      },
      {
        key: 'standard-clause',
        section: 'legal',
        type: 'paragraph',
        required: true,
        readonly: true,
        label: {en: 'Standard clause'},
        instructions: {en: 'Locked unless Legal unlocks it.'},
        initialText: {
          en: 'The parties will resolve disputes through good-faith negotiation.',
        },
      },
      {
        key: 'jurisdiction',
        section: 'legal',
        type: 'paragraph',
        required: true,
        label: {en: 'Jurisdiction'},
        instructions: {en: 'State the governing law.'},
      },
    ],
    checks: [
      {
        id: 'budget_rows',
        kind: 'table_min_rows',
        block: 'budget',
        min: 3,
        message: 'List at least three cost centres.',
      },
      {
        id: 'budget_cells',
        kind: 'table_required_cells',
        block: 'budget',
        columns: ['Cost centre', 'Amount'],
        message: 'Every cost centre needs an amount.',
      },
      {
        id: 'jurisdiction_filled',
        kind: 'block_filled',
        block: 'jurisdiction',
        message: 'State the governing law.',
      },
    ],
  };
}

const YAML_FIXTURE = `schema: 2
id: vendor-policy
version: "1.0.0"
defaultLocale: en
label:
  en: Vendor policy
instructions:
  en: Complete every required section before submitting.
workflow:
  id: flowdoc/single-review
  version: 1
sections:
  - key: finance
    label:
      en: Finance
    instructions:
      en: Budget, assumptions, and financial risks.
    lockOverrideRoles:
      - finance-reviewer
  - key: legal
    label:
      en: Legal
    instructions:
      en: Jurisdiction, obligations, and approvals.
acl:
  finance-reviewer:
    label:
      en: Finance reviewer
    sections:
      finance:
        - edit
        - review
  legal-person:
    label:
      en: Legal counsel
    sections:
      finance:
        - read
      legal:
        - edit
        - review
blocks:
  - key: budget
    section: finance
    type: table
    required: true
    readonly: true
    label:
      en: Budget
    instructions:
      en: One row per cost centre.
    table:
      columns:
        - Cost centre
        - Amount
        - Owner
      initialRows:
        - - Platform
          - "120000"
          - Finance
        - - Security
          - "80000"
          - CISO
        - - Legal
          - "40000"
          - Counsel
  - key: assumptions
    section: finance
    type: paragraph
    required: false
    label:
      en: Assumptions
    instructions:
      en: Optional modelling notes.
  - key: standard-clause
    section: legal
    type: paragraph
    required: true
    readonly: true
    label:
      en: Standard clause
    instructions:
      en: Locked unless Legal unlocks it.
    initialText:
      en: The parties will resolve disputes through good-faith negotiation.
  - key: jurisdiction
    section: legal
    type: paragraph
    required: true
    label:
      en: Jurisdiction
    instructions:
      en: State the governing law.
checks:
  - id: budget_rows
    kind: table_min_rows
    block: budget
    min: 3
    message: List at least three cost centres.
  - id: budget_cells
    kind: table_required_cells
    block: budget
    columns:
      - Cost centre
      - Amount
    message: Every cost centre needs an amount.
  - id: jurisdiction_filled
    kind: block_filled
    block: jurisdiction
    message: State the governing law.
`;

function expectValidationError(
  callback: () => unknown,
  pattern?: RegExp,
): TemplateValidationError {
  try {
    callback();
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    const validationError = error as TemplateValidationError;
    if (pattern !== undefined) {
      expect(validationError.message).toMatch(pattern);
    }
    return validationError;
  }
  throw new Error('expected loadTemplateSource to reject the input');
}

describe('loadTemplateSource', () => {
  it('produces the same canonical manifest and hash from YAML and JSON', () => {
    const fromYaml = parseTemplateManifest(
      loadTemplateSource(YAML_FIXTURE, 'vendor-policy/1.0.0.yaml'),
    );
    const fromJson = parseTemplateManifest(
      loadTemplateSource(
        JSON.stringify(yamlFixtureObject()),
        'vendor-policy/1.0.0.json',
      ),
    );

    expect(fromYaml).toEqual(fromJson);
    expect(canonicalJson(fromYaml)).toBe(canonicalJson(fromJson));
    expect(templateManifestHash(fromYaml)).toBe(templateManifestHash(fromJson));
  });

  it('returns the plain object a YAML document describes', () => {
    expect(loadTemplateSource('schema: 2\nversion: "1.0.0"\n', 'x.yaml')).toEqual({
      schema: 2,
      version: '1.0.0',
    });
    expect(loadTemplateSource('schema: 2\nversion: "1.0.0"\n', 'x.yml')).toEqual({
      schema: 2,
      version: '1.0.0',
    });
    expect(loadTemplateSource('{"schema":2}', 'x.json')).toEqual({schema: 2});
  });

  it.each([
    ['duplicate keys', 'schema: 2\nschema: 2\n'],
    ['an unquoted numeric version', 'schema: 2\nversion: 1.0\n'],
    ['an anchor', 'schema: 2\nlabel: &l\n  en: X\nother: *l\n'],
    ['an anchor without an alias', 'schema: 2\nlabel: &l\n  en: X\n'],
    ['an alias', 'schema: 2\nlabel: &l\n  en: X\nother: *l\n'],
    ['a custom tag', 'schema: !custom 2\n'],
    ['a non-string mapping key', 'schema: 2\n1: value\n'],
    ['malformed YAML', 'schema: [\n'],
  ])('rejects %s', (_name, text) => {
    expectValidationError(() => loadTemplateSource(text, 'x.yaml'));
  });

  it('reports the path for a duplicate key', () => {
    const error = expectValidationError(
      () => loadTemplateSource('schema: 2\nschema: 2\n', 'x.yaml'),
    );
    expect(error.path).toBe('$.schema');
  });

  it('reports the path for an unquoted numeric version', () => {
    const error = expectValidationError(
      () => loadTemplateSource('schema: 2\nversion: 1.0\n', 'x.yaml'),
    );
    expect(error.path).toBe('$.version');
    expect(error.message).toMatch(/quoted/i);
  });

  it('reports the path for a custom tag and an anchor', () => {
    expect(
      expectValidationError(() =>
        loadTemplateSource('schema: !custom 2\n', 'x.yaml'),
      ).path,
    ).toBe('$.schema');
    expect(
      expectValidationError(() =>
        loadTemplateSource('schema: 2\nlabel: &l\n  en: X\n', 'x.yaml'),
      ).path,
    ).toBe('$.label');
  });

  it('wraps malformed JSON and unknown extensions', () => {
    expectValidationError(() => loadTemplateSource('{', 'x.json'));
    expectValidationError(() => loadTemplateSource('schema: 2\n', 'x.txt'));
  });

  it('bounds raw schema-3 YAML/JSON to 256 normalized UTF-8 KiB', () => {
    const jsonAtLimit = `{"schema":3,"pad":"${'x'.repeat(256 * 1024 - 21)}"}`;
    expect(Buffer.byteLength(jsonAtLimit, 'utf8')).toBe(256 * 1024);
    expect(loadTemplateSource(jsonAtLimit, 'tree.json')).toEqual({
      schema: 3,
      pad: 'x'.repeat(256 * 1024 - 21),
    });
    expectValidationError(() =>
      loadTemplateSource(`${jsonAtLimit.slice(0, -2)}x"}`, 'tree.json'),
    );

    const yaml = `schema: 3\npad: ${'é'.repeat(128)}\n`;
    expect(Buffer.byteLength(yaml.normalize('NFC'), 'utf8')).toBeLessThan(256 * 1024);
    expectValidationError(() =>
      loadTemplateSource(`schema: 3\npad: "${'x'.repeat(256 * 1024)}"\n`, 'tree.yaml'),
    );
  });

  it('allows schema-3 YAML depth 64 and rejects depth 65 before materialization', () => {
    const yamlAtDepth = (depth: number) =>
      `schema: 3\npad:\n${Array.from({length: depth - 2}, (_, index) =>
        `${'  '.repeat(index + 1)}nested:\n`,
      ).join('')}${'  '.repeat(depth - 1)}value: true\n`;
    expect(loadTemplateSource(yamlAtDepth(64), 'tree.yaml')).toBeDefined();
    expectValidationError(() => loadTemplateSource(yamlAtDepth(65), 'tree.yaml'));
  });
});
