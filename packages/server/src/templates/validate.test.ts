import {describe, expect, it} from 'vitest';

import {
  canonicalJson,
  parseTemplateManifest,
  templateManifestHash,
} from './validate.js';
import {TemplateValidationError} from './types.js';
import type {
  Schema1DocumentTemplateManifest,
  Schema2DocumentTemplateManifest,
  TemplateBlock,
  TemplateCapability,
  TemplateGrantCapability,
} from './types.js';

type ManifestInput = Omit<
  Schema1DocumentTemplateManifest,
  'defaultLocale'
> & {
  defaultLocale?: string;
};

function validManifest(): ManifestInput {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
    instructions: {en: 'Complete every required section before submitting.'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'heading',
        level: 1,
        label: {en: 'Purpose'},
        required: true,
        instructions: {en: 'State why this policy exists and who it protects.'},
        initialText: {en: 'Purpose'},
      },
      {
        key: 'scope',
        type: 'paragraph',
        required: true,
        label: {en: 'Scope'},
        instructions: {en: 'Say what is in scope and what is explicitly out.'},
      },
      {
        key: 'risks',
        type: 'table',
        required: true,
        label: {en: 'Risks'},
        instructions: {en: 'One risk per row, with mitigation and owner.'},
        table: {columns: ['Risk', 'Mitigation', 'Owner']},
      },
      {
        key: 'appendix',
        type: 'paragraph',
        required: false,
        label: {en: 'Appendix'},
        instructions: {en: 'Optional supporting material.'},
      },
    ],
    checks: [
      {
        id: 'purpose_words',
        kind: 'block_min_words',
        block: 'purpose',
        min: 20,
        message: 'The purpose needs at least 20 words.',
      },
      {
        id: 'scope_filled',
        kind: 'block_filled',
        block: 'scope',
        message: 'The scope is empty.',
      },
      {
        id: 'risks_rows',
        kind: 'table_min_rows',
        block: 'risks',
        min: 3,
        message: 'List at least three risks.',
      },
    ],
  };
}

/** A minimal table block used to build the schema-2 fixtures and patches. */
function block(): TemplateBlock {
  return {
    key: 'budget',
    section: 'finance',
    type: 'table',
    required: true,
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
  };
}

/**
 * The fixture is raw manifest input: ACL capabilities here use the declared
 * vocabulary (`edit`), not the normalized grant vocabulary (`write`).
 */
type Schema2Fixture = Omit<
  Schema2DocumentTemplateManifest,
  'schema' | 'acl' | 'sections' | 'workflow'
> & {
  schema: 2;
  workflow?: Schema2DocumentTemplateManifest['workflow'];
  sections?: Schema2DocumentTemplateManifest['sections'];
  acl?: Record<
    string,
    {
      label: Schema2DocumentTemplateManifest['label'];
      sections: Record<string, TemplateCapability | TemplateCapability[]>;
    }
  >;
};

function schema2Fixture(): Schema2Fixture {
  return {
    schema: 2,
    id: 'controlled-policy',
    version: '2.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy'},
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
      {...block(), readonly: true},
      {
        key: 'assumptions',
        section: 'finance',
        type: 'paragraph',
        required: false,
        label: {en: 'Assumptions'},
        instructions: {en: 'Optional modelling notes.'},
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
    ],
  };
}

function expectValidationError(
  input: unknown,
  pattern: RegExp,
): TemplateValidationError {
  try {
    parseTemplateManifest(input);
  } catch (error) {
    expect(error).toBeInstanceOf(TemplateValidationError);
    const validationError = error as TemplateValidationError;
    expect(validationError.message).toMatch(pattern);
    return validationError;
  }
  throw new Error('expected parseTemplateManifest to reject the input');
}

function hashFixture(): Schema1DocumentTemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
    instructions: {en: 'Complete every required section.'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'heading',
        level: 1,
        label: {en: 'Purpose', ar: 'الغرض'},
        required: true,
        instructions: {en: 'State why this policy exists.'},
        initialText: {en: 'Purpose'},
      },
      {
        key: 'risks',
        type: 'table',
        required: true,
        label: {en: 'Risks', ar: 'المخاطر'},
        instructions: {en: 'One risk per row.'},
        table: {columns: ['Risk', 'Mitigation', 'Owner']},
      },
    ],
    checks: [
      {
        id: 'purpose_words',
        kind: 'block_min_words',
        block: 'purpose',
        min: 20,
        message: 'The purpose needs at least 20 words.',
        severity: 'blocking',
      },
      {
        id: 'risks_rows',
        kind: 'table_min_rows',
        block: 'risks',
        min: 3,
        message: 'List at least three risks.',
        severity: 'blocking',
      },
    ],
  };
}

/** Rebuild every object with the opposite key insertion order. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => reverseKeys(item));
  }
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const reversed: Record<string, unknown> = {};
    for (const key of Object.keys(source).reverse()) {
      reversed[key] = reverseKeys(source[key]);
    }
    return reversed;
  }
  return value;
}

describe('parseTemplateManifest', () => {
  it('parses a valid manifest and applies defaults', () => {
    const manifest = parseTemplateManifest(validManifest());

    expect(manifest.schema).toBe(1);
    expect(manifest.id).toBe('controlled-policy');
    expect(manifest.defaultLocale).toBe('en');
    expect(manifest.checks[0].severity).toBe('blocking');
    expect(manifest.blocks).toHaveLength(4);
    expect(manifest.checks).toHaveLength(3);
  });

  it('accepts plain strings and localized string maps', () => {
    const manifest = validManifest();
    manifest.label = 'Controlled policy';
    manifest.blocks[0].label = {ar: 'الغرض'};
    manifest.blocks[0].instructions = 'Explain the purpose.';

    const parsed = parseTemplateManifest(manifest);
    expect(parsed.label).toBe('Controlled policy');
    expect(parsed.blocks[0].label).toEqual({ar: 'الغرض'});
    expect(parsed.blocks[0].instructions).toBe('Explain the purpose.');
  });

  it('keeps an explicit defaultLocale', () => {
    const manifest = validManifest();
    manifest.defaultLocale = 'ar';
    expect(parseTemplateManifest(manifest).defaultLocale).toBe('ar');
  });

  it('rejects duplicate block keys', () => {
    const manifest = validManifest();
    manifest.blocks = [manifest.blocks[0], {...manifest.blocks[1], key: 'purpose'}];

    const error = expectValidationError(manifest, /duplicate block key/i);
    expect(error.path).toMatch(/blocks\[1\]\.key/);
  });

  it('rejects duplicate check ids', () => {
    const manifest = validManifest();
    manifest.checks = [
      manifest.checks[0],
      {...manifest.checks[1], id: 'purpose_words'},
    ];

    expectValidationError(manifest, /duplicate check id/i);
  });

  it('rejects an unknown block type', () => {
    const manifest = validManifest();
    manifest.blocks[0].type = 'image' as never;

    expectValidationError(manifest, /unsupported block type/i);
  });

  it('requires instructions on a required block', () => {
    const manifest = validManifest();
    delete manifest.blocks[0].instructions;

    expectValidationError(manifest, /instructions/i);
  });

  it('allows an optional block without instructions', () => {
    const manifest = validManifest();
    delete manifest.blocks[3].instructions;

    expect(() => parseTemplateManifest(manifest)).not.toThrow();
  });

  it('rejects a check that targets an unknown block', () => {
    const manifest = validManifest();
    manifest.checks[0].block = 'missing';

    expectValidationError(manifest, /unknown block/i);
  });

  it('rejects a check that targets an optional block', () => {
    const manifest = validManifest();
    manifest.checks[1].block = 'appendix';

    expectValidationError(manifest, /optional block/i);
  });

  it('rejects an unsupported approval mode', () => {
    const manifest = validManifest();
    manifest.approval = {mode: 'parallel' as never, role: 'reviewer'};

    expectValidationError(manifest, /unsupported approval mode/i);
  });

  it('rejects an unsupported approval role', () => {
    const manifest = validManifest();
    manifest.approval = {mode: 'single', role: 'owner' as never};

    expectValidationError(manifest, /approval\.role/i);
  });

  it('rejects a non-SemVer version', () => {
    const manifest = validManifest();
    manifest.version = 'v1';

    expectValidationError(manifest, /semver/i);
  });

  it('rejects an oversized manifest', () => {
    const manifest = validManifest();
    const block = manifest.blocks[1];
    manifest.blocks = Array.from({length: 65}, (_, index) => ({
      ...block,
      key: `block-${index}`,
    }));

    expectValidationError(manifest, /at most 64 blocks/i);
  });

  it('rejects too many checks', () => {
    const manifest = validManifest();
    const check = manifest.checks[0];
    manifest.checks = Array.from({length: 65}, (_, index) => ({
      ...check,
      id: `check-${index}`,
    }));

    expectValidationError(manifest, /at most 64 checks/i);
  });

  it('rejects an empty block list', () => {
    const manifest = validManifest();
    manifest.blocks = [];

    expectValidationError(manifest, /at least 1 block/i);
  });

  it('rejects unknown fields with a path-qualified error', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest & {
      extra?: string;
    };
    manifest.extra = 'nope';

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.extra');
  });

  it('rejects unknown block fields with a path-qualified error', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest;
    (manifest.blocks[0] as Record<string, unknown>).colour = 'red';

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.blocks[0].colour');
  });

  it('rejects unknown check fields with a path-qualified error', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest;
    (manifest.checks[0] as Record<string, unknown>).timeout = 30_000;

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.checks[0].timeout');
  });

  it('rejects unknown approval fields with a path-qualified error', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest;
    (manifest.approval as unknown as Record<string, unknown>).stages = 2;

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.approval.stages');
  });

  it('rejects unknown localized-text keys with a path-qualified error', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest;
    (manifest.label as Record<string, unknown>).fr = 'Politique';

    const error = expectValidationError(manifest, /unknown locale/i);
    expect(error.path).toBe('$.label.fr');
  });

  it('rejects unknown table fields with a path-qualified error', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest;
    (manifest.blocks[2].table as Record<string, unknown>).widths = [1];

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.blocks[2].table.widths');
  });

  it('validates table checks', () => {
    const manifest = validManifest();
    manifest.checks = [
      {
        id: 'risks_cells',
        kind: 'table_required_cells',
        block: 'risks',
        columns: ['Mitigation', 'Owner'],
        message: 'Fill mitigation and owner.',
        severity: 'advisory',
      },
    ];

    const parsed = parseTemplateManifest(manifest);
    expect(parsed.checks[0].severity).toBe('advisory');
    expect(parsed.checks[0].columns).toEqual(['Mitigation', 'Owner']);
  });

  it('requires columns for table_required_cells', () => {
    const manifest = validManifest();
    manifest.checks = [
      {
        id: 'risks_cells',
        kind: 'table_required_cells',
        block: 'risks',
        message: 'Fill mitigation and owner.',
      },
    ];

    expectValidationError(manifest, /columns/i);
  });

  it('rejects a table_required_cells column that is not in the target table', () => {
    const manifest = validManifest();
    manifest.checks = [
      {
        id: 'risks_cells',
        kind: 'table_required_cells',
        block: 'risks',
        columns: ['Mitigation', 'Budget'],
        message: 'Fill mitigation and budget.',
      },
    ];

    const error = expectValidationError(manifest, /not in table block/i);
    expect(error.path).toBe('$.checks[0].columns[1]');
  });

  it('requires min for block_min_words', () => {
    const manifest = validManifest();
    delete manifest.checks[0].min;

    expectValidationError(manifest, /min/i);
  });

  it('rejects a table check that targets a non-table block', () => {
    const manifest = validManifest();
    manifest.checks[2].block = 'scope';

    expectValidationError(manifest, /table block/i);
  });

  it('rejects a table block without columns', () => {
    const manifest = validManifest();
    delete manifest.blocks[2].table;

    expectValidationError(manifest, /table\.columns/i);
  });

  it('rejects a heading level on a paragraph', () => {
    const manifest = validManifest();
    manifest.blocks[1].level = 2;

    expectValidationError(manifest, /level/i);
  });

  it('accepts exactly 64 blocks', () => {
    const manifest = validManifest();
    manifest.blocks = Array.from({length: 64}, (_, index) => ({
      key: `block-${index}`,
      type: 'paragraph' as const,
      required: true,
      label: {en: `Block ${index}`},
      instructions: {en: 'Fill this in.'},
    }));
    manifest.checks = [];

    expect(parseTemplateManifest(manifest).blocks).toHaveLength(64);
  });

  it('accepts exactly 64 checks', () => {
    const manifest = validManifest();
    manifest.checks = Array.from({length: 64}, (_, index) => ({
      id: `check-${index}`,
      kind: 'block_filled' as const,
      block: 'scope',
      message: 'The scope is empty.',
    }));

    expect(parseTemplateManifest(manifest).checks).toHaveLength(64);
  });

  it('accepts zero checks', () => {
    const manifest = validManifest();
    manifest.checks = [];

    expect(parseTemplateManifest(manifest).checks).toEqual([]);
  });

  it('accepts list blocks with initialItems', () => {
    const manifest = validManifest();
    manifest.blocks.push(
      {
        key: 'steps',
        type: 'bulleted-list',
        required: false,
        label: {en: 'Steps'},
        initialItems: ['First', 'Second'],
      },
      {
        key: 'sequence',
        type: 'numbered-list',
        required: false,
        label: {en: 'Sequence'},
        initialItems: ['One', 'Two'],
      },
    );

    const parsed = parseTemplateManifest(manifest);
    expect(parsed.blocks[4].initialItems).toEqual(['First', 'Second']);
    expect(parsed.blocks[5].initialItems).toEqual(['One', 'Two']);
  });

  it('accepts a block_present check', () => {
    const manifest = validManifest();
    manifest.checks = [
      {
        id: 'purpose_present',
        kind: 'block_present',
        block: 'purpose',
        message: 'The purpose block is missing.',
      },
    ];

    expect(parseTemplateManifest(manifest).checks[0].kind).toBe(
      'block_present',
    );
  });

  it('rejects a non-object manifest', () => {
    expectValidationError(null, /manifest must be an object/i);
    expectValidationError([], /manifest must be an object/i);
  });
});

describe('parseTemplateManifest schema 2', () => {
  it('parses a schema-2 manifest with sections, ACL, workflow, and a locked table', () => {
    const manifest = parseTemplateManifest(schema2Fixture());
    expect(manifest.schema).toBe(2);
    expect(manifest.sections?.map((s) => s.key)).toEqual(['finance', 'legal']);
    expect(manifest.acl?.['finance-reviewer'].sections.finance).toEqual([
      'read',
      'comment',
      'write',
      'review',
    ]);
    expect(manifest.workflow).toEqual({
      id: 'flowdoc/single-review',
      version: 1,
    });
    expect(manifest.blocks[0]).toMatchObject({
      section: 'finance',
      readonly: true,
    });
    expect(manifest.blocks[0].table?.initialRows).toHaveLength(3);
  });

  const rejectionCases: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      'missing section',
      {blocks: [{...block(), section: 'missing'}]},
      /unknown section/i,
    ],
    [
      'unknown ACL section',
      {acl: {r: {label: 'R', sections: {missing: ['read']}}}},
      /unknown section/i,
    ],
    [
      'unknown capability',
      {acl: {r: {label: 'R', sections: {finance: ['admin']}}}},
      /capability/i,
    ],
    [
      'unknown workflow',
      {workflow: {id: 'flowdoc/other', version: 1}},
      /unknown workflow/i,
    ],
    [
      'schema 2 approval object',
      {approval: {mode: 'single', role: 'reviewer'}},
      /unknown field/i,
    ],
    [
      'schema 1 section field',
      {schema: 1, blocks: [{...block(), section: 'finance'}]},
      /unknown field/i,
    ],
  ];

  it.each(rejectionCases)('rejects %s', (_name, patch, pattern) => {
    expect(() =>
      parseTemplateManifest({...schema2Fixture(), ...patch}),
    ).toThrow(TemplateValidationError);
    expect(() =>
      parseTemplateManifest({...schema2Fixture(), ...patch}),
    ).toThrow(pattern);
  });

  it('rejects a readonly block whose seed cannot satisfy its blocking check', () => {
    const fixture = schema2Fixture();
    fixture.blocks[0] = {
      ...fixture.blocks[0]!,
      readonly: true,
      initialText: '',
    };
    expect(() => parseTemplateManifest(fixture)).toThrow(
      /read-only|readonly|seed/i,
    );
  });

  it('accepts a readonly text block whose seed satisfies a blocking check', () => {
    const fixture = schema2Fixture();
    fixture.blocks[1] = {
      key: 'summary',
      section: 'finance',
      type: 'paragraph',
      required: true,
      label: {en: 'Summary'},
      instructions: {en: 'Summarise the policy.'},
      initialText: 'A seeded summary with enough words to pass the check.',
      readonly: true,
    };
    fixture.checks = [
      {
        id: 'summary_words',
        kind: 'block_min_words',
        block: 'summary',
        min: 5,
        message: 'Summarise the policy.',
      },
    ];

    expect(parseTemplateManifest(fixture).blocks[1].readonly).toBe(true);
  });

  it('requires sections and workflow for schema 2', () => {
    const withoutSections = schema2Fixture();
    delete withoutSections.sections;
    expectValidationError(withoutSections, /requires sections/i);

    const withoutWorkflow = schema2Fixture();
    delete withoutWorkflow.workflow;
    expectValidationError(withoutWorkflow, /requires workflow/i);
  });

  it('rejects a schema-1 manifest with a block section', () => {
    const manifest = validManifest() as Schema1DocumentTemplateManifest;
    (manifest.blocks[0] as TemplateBlock).section = 'finance';

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.blocks[0].section');
  });

  it('accepts a single capability string and resolves its implications', () => {
    const parsed = parseTemplateManifest({
      ...schema2Fixture(),
      acl: {
        'finance-reviewer': {label: 'Finance reviewer', sections: {finance: 'edit'}},
      },
    }) as Schema2DocumentTemplateManifest;

    expect(parsed.acl?.['finance-reviewer'].sections.finance).toEqual([
      'read',
      'comment',
      'write',
    ]);
  });

  const implicationCases: Array<
    [TemplateCapability, TemplateGrantCapability[]]
  > = [
    ['review', ['read', 'comment', 'review']],
    ['edit', ['read', 'comment', 'write']],
    ['write', ['read', 'comment', 'write']],
    ['comment', ['read', 'comment']],
  ];

  it.each(implicationCases)(
    'normalizes %s to its implied capabilities',
    (declared, expected) => {
      const fixture = schema2Fixture();
      fixture.sections![0].lockOverrideRoles = [];
      fixture.acl = {
        r: {label: 'R', sections: {finance: [declared]}},
      };

      const parsed = parseTemplateManifest(fixture);
      expect(parsed.acl?.r.sections.finance).toEqual(expected);
    },
  );

  it('re-parses its own canonical output', () => {
    const once = parseTemplateManifest(schema2Fixture());
    // The publish CLI stores this normalized manifest. The server must be
    // able to validate it again when it creates a document from the template.
    expect(parseTemplateManifest(once)).toEqual(once);
  });

  it('rejects an unknown lock override role and a role without edit', () => {
    const unknownRole = schema2Fixture();
    unknownRole.sections![0].lockOverrideRoles = ['missing'];
    expectValidationError(unknownRole, /unknown role/i);

    const noEdit = schema2Fixture();
    noEdit.sections![0].lockOverrideRoles = ['legal-person'];
    expectValidationError(noEdit, /edit/i);
  });

  it('rejects more than 50 sections and more than 50 ACL roles', () => {
    const sections = schema2Fixture();
    sections.sections = Array.from({length: 51}, (_, index) => ({
      key: `section-${index}`,
      label: {en: `Section ${index}`},
    }));
    expectValidationError(sections, /at most 50 sections/i);

    const acl = schema2Fixture();
    acl.acl = Object.fromEntries(
      Array.from({length: 51}, (_, index) => [
        `role-${index}`,
        {label: 'Role', sections: {finance: ['read']}},
      ]),
    );
    expectValidationError(acl, /at most 50 acl roles/i);
  });

  it('requires initialRows cells to match the column count', () => {
    const fixture = schema2Fixture();
    fixture.blocks[0] = {
      ...fixture.blocks[0]!,
      table: {
        columns: ['Cost centre', 'Amount', 'Owner'],
        initialRows: [['Platform', '120000']],
      },
    };

    const error = expectValidationError(fixture, /exactly 3 cells/i);
    expect(error.path).toBe('$.blocks[0].table.initialRows[0]');
  });

  it('rejects an unsupported section key slug', () => {
    const fixture = schema2Fixture();
    fixture.sections![0].key = 'Finance';

    expectValidationError(fixture, /\^\[a-z\]/i);
  });
});

describe('templateManifestHash', () => {
  it('returns a lowercase SHA-256 hex digest', () => {
    expect(templateManifestHash(parseTemplateManifest(validManifest()))).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('does not depend on object key order', () => {
    // Deliberately bypass parseTemplateManifest: parsing rebuilds objects in a
    // fixed order and would hide a canonicalizer that never sorts keys.
    const first = hashFixture();
    const second = reverseKeys(first) as Schema1DocumentTemplateManifest;

    expect(canonicalJson(second)).toBe(canonicalJson(first));
    expect(templateManifestHash(second)).toBe(templateManifestHash(first));

    const changed: Schema1DocumentTemplateManifest = {
      ...first,
      checks: first.checks.map((check, index) =>
        index === 0
          ? {...check, message: 'The purpose needs at least 25 words.'}
          : check,
      ),
    };
    expect(templateManifestHash(changed)).not.toBe(
      templateManifestHash(first),
    );
  });

  it('normalizes CRLF line endings to LF', () => {
    const unix = hashFixture();
    unix.instructions = {en: 'Line one\nLine two'};
    const windows = hashFixture();
    windows.instructions = {en: 'Line one\r\nLine two'};

    expect(canonicalJson(windows)).toBe(canonicalJson(unix));
    expect(templateManifestHash(windows)).toBe(templateManifestHash(unix));
  });

  it('normalizes NFC in object keys as well as values', () => {
    const composed = {'caf\u00e9': 'caf\u00e9'};
    const decomposed = {'cafe\u0301': 'cafe\u0301'};

    expect(canonicalJson(decomposed)).toBe(canonicalJson(composed));
  });

  it('normalizes strings to NFC', () => {
    const composed = validManifest();
    composed.label = 'caf\u00e9';
    const decomposed = validManifest();
    decomposed.label = 'cafe\u0301';

    expect(templateManifestHash(parseTemplateManifest(composed))).toBe(
      templateManifestHash(parseTemplateManifest(decomposed)),
    );
  });

  it('changes when content changes', () => {
    const base = parseTemplateManifest(validManifest());
    const changed = parseTemplateManifest({
      ...validManifest(),
      version: '1.0.1',
    });

    expect(templateManifestHash(base)).not.toBe(templateManifestHash(changed));
  });
});
