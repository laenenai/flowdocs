import Ajv, {type ErrorObject} from 'ajv';
import {describe, expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';

const ajv = new Ajv({allErrors: true, strict: false});
const validate = ajv.compile(manifestSchema);

function errorsFor(value: unknown): ErrorObject[] {
  validate(value);
  return validate.errors ?? [];
}

const schemaOne = {
  schema: 1,
  id: 'vendor-policy',
  version: '1.0.0',
  label: {en: 'Vendor policy'},
  approval: {mode: 'single', role: 'reviewer'},
  blocks: [
    {key: 'summary', type: 'paragraph', label: {en: 'Summary'}, required: true},
    {key: 'risks', type: 'bulleted-list', label: 'Risks', required: false, initialItems: ['One']},
    {key: 'matrix', type: 'table', label: {en: 'Matrix'}, required: false, table: {columns: ['A', 'B']}},
  ],
  checks: [
    {id: 'summary-present', kind: 'block_present', block: 'summary', message: 'Summary required'},
    {id: 'summary-words', kind: 'block_min_words', block: 'summary', min: 20, message: 'Too short', severity: 'advisory'},
  ],
};

const schemaTwo = {
  schema: 2,
  id: 'vendor-policy-v2',
  version: '2.0.0',
  label: 'Vendor policy v2',
  workflow: {id: 'flowdoc/single-review', version: 1},
  sections: [{key: 'intro', label: {en: 'Introduction'}, lockOverrideRoles: ['owner']}],
  acl: {
    editor: {
      label: {en: 'Editor'},
      sections: {intro: ['read', 'comment', 'edit']},
    },
  },
  blocks: [
    {key: 'intro', type: 'paragraph', label: {en: 'Intro'}, required: true, section: 'intro', readonly: false},
  ],
  checks: [],
};

const schemaThree = {
  schema: 3,
  kind: 'tree',
  id: 'tree-policy',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Tree policy'},
  acl: {
    owner: {label: {en: 'Owner'}, capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree']},
  },
  authoring: {
    presence: 'required',
    removal: 'subtree',
    addChildren: 'any',
    minChildren: 0,
    maxChildren: null,
    renamable: true,
    movable: {reorder: true, reparent: true},
  },
  sectionTypes: {
    summary: {
      label: {en: 'Summary'},
      content: {kind: 'document', template: {id: 'vendor-policy', version: '1.0.0'}},
      authoring: {presence: 'required'},
    },
    detail: {
      label: {en: 'Detail'},
      content: {kind: 'host', hostType: 'wiki', hostConfig: {page: 'x'}},
      hostTypes: ['wiki'],
      acl: {owner: ['read', 'edit']},
    },
  },
  tree: {
    root: {
      key: 'root',
      type: 'summary',
      label: {en: 'Root'},
      children: [
        {
          key: 'detail',
          type: 'detail',
          label: {en: 'Detail'},
          authoring: {presence: 'optional', initial: 'omitted'},
          children: [],
        },
      ],
    },
  },
};

describe('manifestSchema', () => {
  it('accepts schema-1 authoring input without defaultLocale', () => {
    expect(errorsFor(schemaOne)).toEqual([]);
  });

  it('accepts schema-2 input with the edit capability', () => {
    expect(errorsFor(schemaTwo)).toEqual([]);
  });

  it('accepts schema-3 input with tree policies, placements, and host content', () => {
    expect(errorsFor(schemaThree)).toEqual([]);
  });

  it('accepts a normalized schema-2 manifest using write', () => {
    const normalized = structuredClone(schemaTwo);
    normalized.acl.editor.sections.intro = ['read', 'comment', 'write'];
    expect(errorsFor(normalized)).toEqual([]);
  });

  it('accepts a schema-2 section capability as a single string', () => {
    const scalar = structuredClone(schemaTwo);
    (scalar.acl.editor.sections as Record<string, unknown>).intro = 'read';
    expect(errorsFor(scalar)).toEqual([]);
  });

  it('rejects unknown root fields', () => {
    const errors = errorsFor({...schemaOne, nope: true});
    expect(errors.some((error) => error.keyword === 'additionalProperties')).toBe(true);
  });

  it('rejects an unsupported schema value', () => {
    const errors = errorsFor({...schemaOne, schema: 4});
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects a missing approval on schema 1', () => {
    const missing = structuredClone(schemaOne) as {approval?: unknown};
    delete missing.approval;
    expect(errorsFor(missing).some((error) => error.keyword === 'required')).toBe(true);
  });

  it('rejects an unknown block type', () => {
    const bad = structuredClone(schemaOne);
    bad.blocks[0].type = 'video';
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('rejects a numeric version', () => {
    const bad = {...schemaOne, version: 1.0};
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('rejects a schema-3 defaultLocale outside en/ar', () => {
    expect(errorsFor({...schemaThree, defaultLocale: 'fr'}).length).toBeGreaterThan(0);
  });

  it('rejects a schema-3 placement missing children', () => {
    const bad = structuredClone(schemaThree);
    delete (bad.tree.root.children[0] as {children?: unknown}).children;
    expect(errorsFor(bad).some((error) => error.keyword === 'required')).toBe(true);
  });
});
