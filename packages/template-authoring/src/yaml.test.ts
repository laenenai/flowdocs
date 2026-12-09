import {parse} from 'yaml';
import {describe, expect, it} from 'vitest';

import {manifestToYaml} from './yaml.js';

const schemaOne = {
  schema: 1,
  id: 'policy',
  version: '1.0.0',
  label: {en: 'Policy'},
  sections: [{key: 'summary', label: {en: 'Summary'}}],
  blocks: [
    {key: 'summary', type: 'paragraph', required: true, label: {en: 'Summary'}},
  ],
  checks: [],
};

const schemaTwo = {
  schema: 2,
  id: 'policy-two',
  version: '2.0.0',
  label: {en: 'Policy two', de: 'Richtlinie zwei'},
  sections: [
    {key: 'intro', label: {en: 'Introduction'}},
    {key: 'rules', label: {en: 'Rules'}},
  ],
  blocks: [
    {key: 'intro', type: 'paragraph', required: false, label: {en: 'Intro'}},
    {key: 'rules', type: 'paragraph', required: true, label: {en: 'Rules'}},
  ],
  checks: [{key: 'rules-check', label: {en: 'Rules read'}}],
};

const schemaThree = {
  schema: 3,
  kind: 'tree',
  id: 'tree-policy',
  version: '1.0.0',
  label: {en: 'Tree policy'},
  sectionTypes: {
    summary: {label: {en: 'Summary'}, authoring: {presence: 'required'}},
    detail: {label: {en: 'Detail'}, authoring: {presence: 'optional'}},
  },
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: ['edit', 'review']},
  },
  tree: {
    root: {
      key: 'root',
      type: 'summary',
      children: [{key: 'detail', type: 'detail', children: []}],
    },
  },
};

describe('manifestToYaml', () => {
  it('emits a readable mapping with one trailing newline', () => {
    expect(
      manifestToYaml({
        schema: 2,
        id: 'vendor-policy',
        version: '1.0.0',
        label: {en: 'Vendor policy'},
      }),
    ).toBe(
      'schema: 2\nid: vendor-policy\nversion: 1.0.0\nlabel:\n  en: Vendor policy\n',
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
    expect(yaml).toContain('yes: "yes"');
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
      schema: 3,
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
        'schema: 3',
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
    expect(parse(manifestToYaml({text: 'one\n'}))).toEqual({text: 'one\n'});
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
    for (const manifest of [schemaOne, schemaTwo, schemaThree]) {
      expect(parse(manifestToYaml(manifest))).toEqual(manifest);
    }
  });
});
