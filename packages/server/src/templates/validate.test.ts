import {describe, expect, it} from 'vitest';

import {
  parseTemplateManifest,
  templateManifestHash,
} from './validate.js';
import {TemplateValidationError} from './types.js';
import type {TemplateManifest} from './types.js';

type ManifestInput = Omit<TemplateManifest, 'defaultLocale'> & {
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
    manifest.approval.mode = 'parallel' as never;

    expectValidationError(manifest, /unsupported approval mode/i);
  });

  it('rejects an unsupported approval role', () => {
    const manifest = validManifest();
    manifest.approval.role = 'owner' as never;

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
    const manifest = validManifest() as TemplateManifest & {
      extra?: string;
    };
    manifest.extra = 'nope';

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.extra');
  });

  it('rejects unknown block fields with a path-qualified error', () => {
    const manifest = validManifest() as TemplateManifest;
    (manifest.blocks[0] as Record<string, unknown>).colour = 'red';

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.blocks[0].colour');
  });

  it('rejects unknown check fields with a path-qualified error', () => {
    const manifest = validManifest() as TemplateManifest;
    (manifest.checks[0] as Record<string, unknown>).timeout = 30_000;

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.checks[0].timeout');
  });

  it('rejects unknown approval fields with a path-qualified error', () => {
    const manifest = validManifest() as TemplateManifest;
    (manifest.approval as Record<string, unknown>).stages = 2;

    const error = expectValidationError(manifest, /unknown field/i);
    expect(error.path).toBe('$.approval.stages');
  });

  it('rejects unknown localized-text keys with a path-qualified error', () => {
    const manifest = validManifest() as TemplateManifest;
    (manifest.label as Record<string, unknown>).fr = 'Politique';

    const error = expectValidationError(manifest, /unknown locale/i);
    expect(error.path).toBe('$.label.fr');
  });

  it('rejects unknown table fields with a path-qualified error', () => {
    const manifest = validManifest() as TemplateManifest;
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

  it('rejects a non-object manifest', () => {
    expectValidationError(null, /manifest must be an object/i);
    expectValidationError([], /manifest must be an object/i);
  });
});

describe('templateManifestHash', () => {
  it('returns a lowercase SHA-256 hex digest', () => {
    expect(templateManifestHash(parseTemplateManifest(validManifest()))).toMatch(
      /^[0-9a-f]{64}$/,
    );
  });

  it('does not depend on object key order', () => {
    const first = validManifest();
    const second: ManifestInput = {
      checks: first.checks.map((check) => ({
        message: check.message,
        min: check.min,
        block: check.block,
        kind: check.kind,
        id: check.id,
      })),
      blocks: first.blocks.map((block) => ({
        table: block.table,
        instructions: block.instructions,
        label: block.label,
        required: block.required,
        type: block.type,
        key: block.key,
        level: block.level,
        initialText: block.initialText,
      })),
      approval: {role: 'reviewer', mode: 'single'},
      instructions: first.instructions,
      label: {ar: 'سياسة مضبوطة', en: 'Controlled policy'},
      version: first.version,
      id: first.id,
      schema: 1,
    };

    expect(templateManifestHash(parseTemplateManifest(first))).toBe(
      templateManifestHash(parseTemplateManifest(second)),
    );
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
