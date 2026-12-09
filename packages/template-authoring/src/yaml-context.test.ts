import {expect, it} from 'vitest';

import {manifestSchema} from './manifest-schema.js';
import {
  readYamlPath,
  resolveSchemaNode,
  schemaOptions,
  type YamlContext,
} from './yaml-context.js';

function at(marked: string): {text: string; pos: number} {
  const pos = marked.indexOf('|');
  if (pos < 0) throw new Error('missing cursor marker');
  return {text: marked.slice(0, pos) + marked.slice(pos + 1), pos};
}

it('reads the root key position', () => {
  const {text, pos} = at('schema: 1\n|');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: [], mode: 'key', indent: 0, onSequenceItem: false,
  });
});

it('reads a nested mapping key position', () => {
  const {text, pos} = at('schema: 1\nlabel:\n  |');
  expect(readYamlPath(text, pos)).toMatchObject({path: ['label'], mode: 'key', indent: 2});
});

it('reads a nested value position', () => {
  const {text, pos} = at('schema: 1\nlabel:\n  en: |');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['label'], mode: 'value', key: 'en', indent: 2,
  });
});

it('treats a blank item line as opening the item object', () => {
  const {text, pos} = at('schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - |');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks'],
    mode: 'key',
    indent: 8,
    onSequenceItem: true,
  });
});

it('reads an item field and its siblings', () => {
  const {text, pos} = at(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        |',
  );
  const context = readYamlPath(text, pos);
  expect(context).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks', '[]'],
    mode: 'key',
    indent: 8,
  });
  expect(context.siblingKeys).toEqual(['key']);
});

it('does not duplicate the item frame on a second item', () => {
  const {text, pos} = at(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n      - |',
  );
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks'],
    mode: 'key',
    indent: 8,
    onSequenceItem: true,
  });
});

it('reads an item value position', () => {
  const {text, pos} = at(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |',
  );
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['sectionTypes', 'overview', 'blocks', '[]'],
    mode: 'value',
    key: 'type',
    indent: 8,
  });
});

it('reads a nested placement path', () => {
  const {text, pos} = at('schema: 1\ntree:\n  root:\n    key: root\n    |');
  expect(readYamlPath(text, pos)).toMatchObject({path: ['tree', 'root'], mode: 'key', indent: 4});
});

it('reads a nested sequence item path', () => {
  const {text, pos} = at(
    'schema: 1\ntree:\n  root:\n    children:\n      - key: a\n        |',
  );
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['tree', 'root', 'children', '[]'], mode: 'key', indent: 8,
  });
});

it('ignores blank lines and comments', () => {
  const {text, pos} = at('schema: 1\n\n# note\nlabel:\n  |');
  expect(readYamlPath(text, pos)).toMatchObject({path: ['label'], mode: 'key'});
});

it('reads a flow-array value position', () => {
  const {text, pos} = at('schema: 1\nacl:\n  owner:\n    capabilities: [read, |');
  expect(readYamlPath(text, pos)).toMatchObject({
    path: ['acl', 'owner'], mode: 'value', key: 'capabilities',
  });
});

function contextFor(marked: string): YamlContext {
  const {text, pos} = at(marked);
  return readYamlPath(text, pos);
}

it('offers the schema-1 tree root fields', () => {
  const context = contextFor('schema: 1\n|');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  const labels = options.map((option) => option.label);
  expect(labels).toEqual(
    expect.arrayContaining(['kind', 'id', 'version', 'acl', 'tree', 'sectionTypes']),
  );
  expect(labels).not.toContain('approval');
  expect(labels).not.toContain('sections');
});

it('resolves $ref keys for localized text', () => {
  const context = contextFor('schema: 1\nlabel:\n  |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(['en', 'ar']);
});

it('resolves array item keys', () => {
  const context = contextFor('schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['key', 'type', 'label']),
  );
});

it('offers enum values for a block type', () => {
  const context = contextFor(
    'schema: 1\nsectionTypes:\n  overview:\n    blocks:\n      - key: a\n        type: |',
  );
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['heading', 'paragraph', 'table']),
  );
});

it('offers capability values inside a flow array', () => {
  const context = contextFor('schema: 1\nacl:\n  owner:\n    capabilities: [read, |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['read', 'edit', 'manage_tree']),
  );
});

it('merges the content oneOf branches', () => {
  const context = contextFor('schema: 1\nsectionTypes:\n  overview:\n    content:\n      |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['kind', 'hostType', 'hostConfig']),
  );
  // The `kind` property is a {oneOf: [...]} wrapper produced by the merge;
  // its detail is derived from the branches instead of being lost.
  expect(options.find((option) => option.label === 'kind')?.detail).toBe('enum');
});

it('offers both content kinds from the merged oneOf', () => {
  const context = contextFor('schema: 1\nsectionTypes:\n  overview:\n    content:\n      kind: |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['document', 'host']),
  );
});

it('resolves placement keys', () => {
  const context = contextFor('schema: 1\ntree:\n  root:\n    |');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['key', 'type', 'label', 'authoring', 'children']),
  );
});

it('offers check fields and check kinds', () => {
  const fields = contextFor('schema: 1\nsectionTypes:\n  overview:\n    checks:\n      - |');
  expect(schemaOptions(resolveSchemaNode(manifestSchema, fields), fields).map((o) => o.label)).toEqual(
    expect.arrayContaining(['id', 'kind', 'block', 'message']),
  );
  const kinds = contextFor(
    'schema: 1\nsectionTypes:\n  overview:\n    checks:\n      - kind: |',
  );
  expect(schemaOptions(resolveSchemaNode(manifestSchema, kinds), kinds).map((o) => o.label)).toEqual(
    expect.arrayContaining(['block_present', 'table_min_rows']),
  );
});

it('filters keys already used in the mapping', () => {
  const context = contextFor('schema: 1\nid: x\n|');
  const options = schemaOptions(resolveSchemaNode(manifestSchema, context), context);
  expect(options.map((option) => option.label)).not.toContain('id');
});

function rootContext(overrides: Partial<YamlContext> = {}): YamlContext {
  return {
    path: [],
    mode: 'key',
    key: null,
    indent: 0,
    siblingKeys: [],
    onSequenceItem: false,
    ...overrides,
  };
}

it('terminates on a self-referencing oneOf branch', () => {
  const cyclic: Record<string, unknown> = {
    definitions: {
      loop: {
        oneOf: [
          {$ref: '#/definitions/loop'},
          {properties: {stop: {const: 'end'}}},
        ],
      },
    },
    properties: {
      root: {$ref: '#/definitions/loop'},
    },
  };
  const context = rootContext({path: ['root']});
  const options = schemaOptions(resolveSchemaNode(cyclic, context), context);
  expect(options.map((option) => option.label)).toEqual(['stop']);
  expect(options[0].detail).toBe('enum');
});

it('terminates when oneOf branches share a cycle', () => {
  const leaf: Record<string, unknown> = {enum: ['leaf']};
  const loop: Record<string, unknown> = {oneOf: [leaf, {enum: ['stem']}]};
  leaf.oneOf = [loop];
  const cyclic: Record<string, unknown> = {properties: {root: loop}};
  const context = rootContext({mode: 'value', key: 'root'});
  const options = schemaOptions(resolveSchemaNode(cyclic, context), context);
  expect(options.map((option) => option.label)).toEqual(
    expect.arrayContaining(['leaf', 'stem']),
  );
});
