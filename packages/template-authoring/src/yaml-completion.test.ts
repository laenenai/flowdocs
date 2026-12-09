import {CompletionContext, type CompletionResult} from '@codemirror/autocomplete';
import {yaml} from '@codemirror/lang-yaml';
import {EditorState} from '@codemirror/state';
import {describe, expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';
import {yamlManifestCompletion} from './yaml-completion.js';

function optionsAt(marked: string, explicit = true) {
  const pos = marked.indexOf('|');
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const state = EditorState.create({doc, extensions: [yaml()]});
  const source = yamlManifestCompletion(manifestSchema);
  // The source is synchronous by contract; narrow away the promise variant
  // of CompletionSource's return type for the assertions below.
  const result = source(new CompletionContext(state, pos, explicit)) as CompletionResult | null;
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
});
