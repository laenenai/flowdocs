import {parse} from 'yaml';
import {describe, expect, it} from 'vitest';

import {manifestToYaml} from './yaml.js';

const minimalTree = {
  schema: 1,
  kind: 'tree',
  id: 'policy',
  version: '1.0.0',
  label: {en: 'Policy'},
  sectionTypes: {
    overview: {
      label: {en: 'Overview'},
      review: 'required',
      blocks: [{key: 'summary', type: 'paragraph', required: true, label: {en: 'Summary'}}],
      checks: [{id: 'summary-filled', kind: 'block_filled', block: 'summary', message: 'Fill it'}],
    },
  },
  tree: {
    root: {key: 'root', type: 'overview', label: {en: 'Policy'}, children: []},
  },
};

const structuredTree = {
  schema: 1,
  kind: 'tree',
  id: 'tree-policy',
  version: '1.0.0',
  label: {en: 'Tree policy', de: 'Richtlinie'},
  authoring: {presence: 'optional'},
  sectionTypes: {
    overview: {
      label: {en: 'Overview'},
      review: 'required',
      content: {kind: 'document'},
      blocks: [
        {key: 'summary', type: 'paragraph', required: true, label: {en: 'Summary'}},
      ],
      checks: [
        {id: 'summary-filled', kind: 'block_filled', block: 'summary', message: 'Fill it', severity: 'blocking'},
      ],
    },
    details: {
      label: {en: 'Details'},
      review: 'optional',
      content: {kind: 'document'},
      blocks: [
        {key: 'items', type: 'table', required: true, label: {en: 'Items'}},
      ],
      checks: [],
    },
  },
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: ['edit', 'review', 'manage_tree']},
  },
  tree: {
    root: {
      key: 'root',
      type: 'overview',
      label: {en: 'Tree policy'},
      children: [
        {key: 'summary', type: 'overview', label: {en: 'Summary'}, children: []},
        {key: 'detail', type: 'details', label: {en: 'Detail'}, children: []},
      ],
    },
  },
};

describe('manifestToYaml', () => {
  it('emits a readable mapping with one trailing newline', () => {
    expect(
      manifestToYaml({
        schema: 1,
        id: 'vendor-policy',
        version: '1.0.0',
        label: {en: 'Vendor policy'},
      }),
    ).toBe(
      'schema: 1\nid: vendor-policy\nversion: 1.0.0\nlabel:\n  en: Vendor policy\n',
    );
  });

  it('quotes strings YAML would otherwise coerce or misread', () => {
    const value = {
      version: '1.0',
      yes: 'yes',
      no: 'no',
      on: 'on',
      off: 'off',
      nullish: 'null',
      tilde: '~',
      colon: 'a: b',
      hash: 'a # b',
      leading: '- item',
      padded: ' padded ',
      quoted: '"x"',
      hex: '0x10',
      infinity: '.inf',
    };
    const yaml = manifestToYaml(value);
    expect(yaml).toContain('version: "1.0"');
    expect(yaml).toContain('"yes": "yes"');
    expect(yaml).toContain('"no": "no"');
    expect(yaml).toContain('"on": "on"');
    expect(yaml).toContain('"off": "off"');
    expect(yaml).toContain('nullish: "null"');
    expect(yaml).toContain('colon: "a: b"');
    expect(yaml).toContain('hash: "a # b"');
    expect(yaml).toContain('leading: "- item"');
    expect(yaml).toContain('padded: " padded "');
    expect(yaml).toContain('hex: "0x10"');
    expect(yaml).toContain('infinity: ".inf"');
    expect(parse(yaml)).toEqual(value);
  });

  it('emits compact arrays of mappings', () => {
    const value = {
      schema: 1,
      kind: 'tree',
      sectionTypes: {summary: {label: {en: 'Summary'}}},
      tree: {
        root: {
          key: 'root',
          type: 'summary',
          children: [{key: 'detail', type: 'summary'}],
        },
      },
    };
    expect(manifestToYaml(value)).toBe(
      [
        'schema: 1',
        'kind: tree',
        'sectionTypes:',
        '  summary:',
        '    label:',
        '      en: Summary',
        'tree:',
        '  root:',
        '    key: root',
        '    type: summary',
        '    children:',
        '      - key: detail',
        '        type: summary',
      ].join('\n') + '\n',
    );
    expect(parse(manifestToYaml(value))).toEqual(value);
  });

  it('uses literal blocks for multi-line strings', () => {
    const value = {instructions: 'line one\nline two'};
    expect(manifestToYaml(value)).toBe('instructions: |-\n  line one\n  line two\n');
    expect(parse(manifestToYaml(value))).toEqual(value);
    expect(manifestToYaml({text: 'one\n'})).toBe('text: |\n  one\n');
    expect(parse(manifestToYaml({text: 'one\n'}))).toEqual({text: 'one\n'});
    expect(parse(manifestToYaml({text: 'a\nb'}))).toEqual({text: 'a\nb'});
    expect(parse(manifestToYaml({text: 'a\n\nb'}))).toEqual({text: 'a\n\nb'});
    expect(parse(manifestToYaml({items: ['a\nb']}))).toEqual({items: ['a\nb']});
  });

  it('round-trips strings with multiple trailing newlines', () => {
    const value = {text: 'one\n\n', nested: {items: ['a\n\n']}};
    const yaml = manifestToYaml(value);
    expect(parse(yaml)).toEqual(value);
  });

  it('round-trips empty containers, scalars, and unicode', () => {
    const value = {
      emptyMap: {},
      emptyList: [],
      enabled: false,
      count: 0,
      label: 'café',
      note: 'null',
    };
    expect(parse(manifestToYaml(value))).toEqual(value);
  });

  it('round-trips complete schema fixtures', () => {
    for (const manifest of [minimalTree, structuredTree]) {
      expect(parse(manifestToYaml(manifest))).toEqual(manifest);
    }
  });

  it('quotes a top-level document-end marker scalar', () => {
    expect(manifestToYaml('...')).toBe('"..."\n');
    expect(parse(manifestToYaml('...'))).toBe('...');
  });

  it('quotes mapping keys that YAML would resolve to booleans or null', () => {
    const value = {y: 1, n: 2, yes: 3, no: 4, on: 5, off: 6};
    const yaml = manifestToYaml(value);
    expect(yaml).toBe('"y": 1\n"n": 2\n"yes": 3\n"no": 4\n"on": 5\n"off": 6\n');
    expect(parse(yaml)).toEqual(value);
  });

  it('emits boolean-like and null-like mapping keys as exact strings', () => {
    const value = {
      true: 1,
      false: 2,
      null: 3,
      True: 4,
      TRUE: 5,
      False: 6,
      FALSE: 7,
      Null: 8,
      NULL: 9,
    };
    const yaml = manifestToYaml(value);
    expect(yaml).toBe(
      [
        '"true": 1',
        '"false": 2',
        '"null": 3',
        '"True": 4',
        '"TRUE": 5',
        '"False": 6',
        '"FALSE": 7',
        '"Null": 8',
        '"NULL": 9',
      ].join('\n') + '\n',
    );
    // Object keys stringify in JavaScript, so assert the parsed key types via a
    // Map: the YAML core schema would otherwise resolve them to booleans/null.
    const map = parse(yaml, {mapAsMap: true}) as Map<unknown, unknown>;
    const keys = [...map.keys()];
    expect(keys.every((key) => typeof key === 'string')).toBe(true);
    expect(keys).toEqual(['true', 'false', 'null', 'True', 'TRUE', 'False', 'FALSE', 'Null', 'NULL']);
    expect([...map.values()]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('emits schema-1 section type keys as exact strings', () => {
    const value = {
      sectionTypes: {
        true: {label: {en: 'True'}},
        null: {label: {en: 'Null'}},
      },
    };
    const yaml = manifestToYaml(value);
    const map = parse(yaml, {mapAsMap: true}) as Map<string, unknown>;
    const sectionTypes = map.get('sectionTypes') as Map<unknown, unknown>;
    const keys = [...sectionTypes.keys()];
    expect(keys.every((key) => typeof key === 'string')).toBe(true);
    expect(keys).toEqual(['true', 'null']);
    const trueType = sectionTypes.get('true') as Map<string, unknown>;
    expect((trueType.get('label') as Map<string, unknown>).get('en')).toBe('True');
    expect(parse(yaml)).toEqual(value);
  });
});
