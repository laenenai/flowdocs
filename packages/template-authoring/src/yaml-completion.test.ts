import {CompletionContext, type CompletionResult} from '@codemirror/autocomplete';
import {yaml} from '@codemirror/lang-yaml';
import {EditorState} from '@codemirror/state';
import {describe, expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';
import {yamlManifestCompletion} from './yaml-completion.js';

function resultAt(marked: string, explicit = true): CompletionResult | null {
  const pos = marked.indexOf('|');
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const state = EditorState.create({doc, extensions: [yaml()]});
  const source = yamlManifestCompletion(manifestSchema);
  // The source is synchronous by contract; narrow away the promise variant
  // of CompletionSource's return type for the assertions below.
  return source(new CompletionContext(state, pos, explicit)) as CompletionResult | null;
}

function optionsAt(marked: string, explicit = true) {
  const result = resultAt(marked, explicit);
  return result === null ? null : result.options.map((option) => option.label);
}

describe('yamlManifestCompletion', () => {
  it('completes nested keys', () => {
    expect(optionsAt('schema: 1\nlabel:\n  |')).toEqual(['en', 'ar']);
  });

  it('completes sequence-item keys and hides used ones', () => {
    const labels = optionsAt(
      'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        |',
    );
    expect(labels).toEqual(expect.arrayContaining(['type', 'label']));
    expect(labels).not.toContain('key');
  });

  it('completes enum values', () => {
    expect(
      optionsAt(
        'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |',
      ),
    ).toEqual(expect.arrayContaining(['paragraph', 'table']));
  });

  it('completes on a blank nested line with Ctrl+Space', () => {
    expect(
      optionsAt('schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - |', true),
    ).toEqual(expect.arrayContaining(['key', 'type']));
  });

  it('completes root fields', () => {
    expect(optionsAt('schema: 1\n|')).toEqual(
      expect.arrayContaining(['kind', 'acl', 'sectionTypes', 'tree']),
    );
  });

  it('returns null where no schema applies', () => {
    expect(optionsAt('schema: 1\nnope:\n  |')).toBeNull();
  });

  it('completes after a bare dash without replacing the marker', () => {
    const marked = 'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      -|';
    const result = resultAt(marked);
    expect(result).not.toBeNull();
    expect(result!.options.map((option) => option.label)).toEqual(
      expect.arrayContaining(['key', 'type', 'label']),
    );
    expect(result!.from).toBe(marked.indexOf('|'));
  });

  it('still replaces a typed key prefix', () => {
    const marked = 'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n    ty|';
    const result = resultAt(marked);
    expect(result).not.toBeNull();
    expect(result!.from).toBe(marked.indexOf('|') - 'ty'.length);
  });

  it('still consumes hyphens inside values', () => {
    const marked =
      'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: bulleted-|';
    const result = resultAt(marked);
    expect(result).not.toBeNull();
    expect(result!.from).toBe(marked.indexOf('|') - 'bulleted-'.length);
  });

  it('carries schema metadata on completions', () => {
    const root = resultAt('schema: 1\n|');
    expect(root).not.toBeNull();
    const tree = root!.options.find((option) => option.label === 'tree');
    expect(tree).toBeDefined();
    expect(tree!.detail).toBe('object');
    expect(tree!.info).toBe(
      'Root-first placement graph describing where each section type appears.',
    );
    expect(root!.validFor).toBeInstanceOf(RegExp);
    expect((root!.validFor as RegExp).test('tree')).toBe(true);

    const marked =
      'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |';
    const block = resultAt(marked);
    expect(block).not.toBeNull();
    const paragraph = block!.options.find((option) => option.label === 'paragraph');
    expect(paragraph).toBeDefined();
    expect(paragraph!.type).toBe('enum');
    expect(block!.from).toBe(marked.indexOf('|'));
  });
});
