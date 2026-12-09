import Ajv, {type ErrorObject} from 'ajv';
import {describe, expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';

const ajv = new Ajv({allErrors: true, strict: false});
const validate = ajv.compile(manifestSchema);

function errorsFor(value: unknown): ErrorObject[] {
  validate(value);
  return validate.errors ?? [];
}

const treeManifest = {
  schema: 1,
  kind: 'tree',
  id: 'tree-policy',
  version: '1.0.0',
  defaultLocale: 'en',
  label: {en: 'Tree policy'},
  instructions: {en: 'Author a policy tree.'},
  workflow: {id: 'flowdoc/single-review', version: 1},
  acl: {
    owner: {
      label: {en: 'Owner'},
      capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
    },
    editor: {
      label: {en: 'Editor'},
      capabilities: ['read', 'comment', 'edit'],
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
    overview: {
      label: {en: 'Overview'},
      content: {kind: 'document'},
      review: 'required',
      blocks: [
        {
          key: 'summary',
          type: 'paragraph',
          label: {en: 'Summary'},
          required: true,
          instructions: {en: 'Summarize the work.'},
        },
        {
          key: 'items',
          type: 'table',
          label: {en: 'Items'},
          required: false,
          readonly: true,
          table: {columns: ['Item', 'Owner']},
        },
      ],
      checks: [
        {
          id: 'summary-filled',
          kind: 'block_filled',
          block: 'summary',
          message: 'Fill in the summary.',
          severity: 'blocking',
        },
      ],
    },
    detail: {
      label: {en: 'Detail'},
      content: {kind: 'host', hostType: 'wiki', hostConfig: {page: 'x'}},
      hostTypes: ['wiki'],
      authoring: {presence: 'optional'},
      acl: {owner: ['read', 'edit']},
      review: 'none',
    },
  },
  tree: {
    root: {
      key: 'root',
      type: 'overview',
      label: {en: 'Root'},
      authoring: {
        presence: 'required',
        removal: 'forbid',
        addChildren: ['detail'],
        minChildren: 0,
        maxChildren: null,
        renamable: true,
        movable: {reorder: false, reparent: false},
      },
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
  it('accepts a schema-1 tree with policies, placements, blocks, and host content', () => {
    expect(errorsFor(treeManifest)).toEqual([]);
  });

  it('rejects schema 2 and schema 3 inputs', () => {
    expect(errorsFor({...treeManifest, schema: 2}).length).toBeGreaterThan(0);
    expect(errorsFor({...treeManifest, schema: 3}).length).toBeGreaterThan(0);
  });

  it('rejects the retired document-template fields', () => {
    const withApproval = {...treeManifest, approval: {mode: 'single', role: 'reviewer'}};
    expect(
      errorsFor(withApproval).some((error) => error.keyword === 'additionalProperties'),
    ).toBe(true);
    const withLegacyMigration = {
      ...treeManifest,
      legacyMigration: {rootPlacement: 'root', sectionType: 'overview'},
    };
    expect(
      errorsFor(withLegacyMigration).some(
        (error) => error.keyword === 'additionalProperties',
      ),
    ).toBe(true);
  });

  it('rejects unknown root fields', () => {
    const errors = errorsFor({...treeManifest, nope: true});
    expect(errors.some((error) => error.keyword === 'additionalProperties')).toBe(true);
  });

  it('requires kind tree', () => {
    expect(errorsFor({...treeManifest, kind: 'document'}).length).toBeGreaterThan(0);
  });

  it('requires the complete baseline authoring policy', () => {
    const missing = structuredClone(treeManifest) as {
      authoring: Record<string, unknown>;
    };
    delete missing.authoring.movable;
    expect(errorsFor(missing).some((error) => error.keyword === 'required')).toBe(true);
  });

  it('requires an explicit owner role', () => {
    const missing = structuredClone(treeManifest) as {acl: Record<string, unknown>};
    delete missing.acl.owner;
    expect(errorsFor(missing).some((error) => error.keyword === 'required')).toBe(true);
  });

  it('rejects an unknown block type', () => {
    const bad = structuredClone(treeManifest);
    bad.sectionTypes.overview.blocks[0]!.type = 'video';
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('rejects a numeric version', () => {
    const bad = {...treeManifest, version: 1.0};
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('rejects a defaultLocale outside en/ar', () => {
    expect(errorsFor({...treeManifest, defaultLocale: 'fr'}).length).toBeGreaterThan(0);
  });

  it('rejects a placement missing children', () => {
    const bad = structuredClone(treeManifest);
    delete (bad.tree.root.children[0] as {children?: unknown}).children;
    expect(errorsFor(bad).some((error) => error.keyword === 'required')).toBe(true);
  });

  it('rejects a section capability that is not an array', () => {
    const bad = structuredClone(treeManifest);
    (bad.acl.editor as {capabilities: unknown}).capabilities = 'read';
    expect(errorsFor(bad).length).toBeGreaterThan(0);
  });

  it('documents the fields people author most', () => {
    const root = manifestSchema as {
      properties?: Record<string, {description?: string}>;
      definitions?: Record<string, {properties?: Record<string, {description?: string}>}>;
    };
    const described = (node?: {description?: string}) =>
      typeof node?.description === 'string' && node.description.length > 0;
    expect(described(root.properties?.id)).toBe(true);
    expect(described(root.properties?.version)).toBe(true);
    expect(described(root.properties?.label)).toBe(true);
    expect(described(root.properties?.sectionTypes)).toBe(true);
    expect(described(root.properties?.tree)).toBe(true);
    expect(described(root.definitions?.block?.properties?.type)).toBe(true);
    expect(described(root.definitions?.check?.properties?.kind)).toBe(true);
    expect(described(root.definitions?.placement?.properties?.children)).toBe(true);
  });
});
