import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({pool: {query: mocks.query}}));

import {
  BLANK_TREE,
  BLANK_TREE_MANIFEST,
  BUILT_IN_DEFAULT_TREE,
  DEFAULT_TREE_MANIFEST,
  DefaultTreeTemplateUnavailable,
  ensureBuiltInTreeTemplates,
  readDefaultTreeTemplate,
  verifyDefaultTreeTemplate,
} from './default-tree.js';
import {TemplateVersionExists} from './db.js';
import {parseTreeTemplateManifest} from './tree-manifest.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import type {TemplateRecord} from './types.js';
import {templateManifestHash} from './validate.js';

function treeRow(
  manifest: TreeTemplateManifest,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    template_id: manifest.id,
    version: manifest.version,
    scope: 'deployment',
    bucket: null,
    status: 'published',
    label: manifest.label,
    manifest,
    manifest_hash: templateManifestHash(manifest),
    created_by: null,
    created_at: new Date('2026-12-08T10:00:00.000Z'),
    published_at: new Date('2026-12-08T10:00:00.000Z'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('built-in identities', () => {
  it('serves flowdoc/blank-tree@1.0.0 as the default', () => {
    expect(BUILT_IN_DEFAULT_TREE).toEqual({id: 'flowdoc/blank-tree', version: '1.0.0'});
    expect(BLANK_TREE_MANIFEST.schema).toBe(1);
    expect(BLANK_TREE_MANIFEST.kind).toBe('tree');
    expect(BLANK_TREE_MANIFEST.workflow).toBeUndefined();
    expect(BLANK_TREE_MANIFEST.sectionTypes.section?.review).toBe('none');
    expect(BLANK_TREE_MANIFEST.tree.root.authoring?.addChildren).toBe('any');
    expect(BLANK_TREE_MANIFEST.tree.root.authoring?.removal).toBe('forbid');
  });

  it('keeps a structured default with a required section and blocking check', () => {
    expect(DEFAULT_TREE_MANIFEST.workflow).toEqual({
      id: 'flowdoc/single-review',
      version: 1,
    });
    expect(DEFAULT_TREE_MANIFEST.sectionTypes.overview?.review).toBe('required');
    expect(DEFAULT_TREE_MANIFEST.sectionTypes.overview?.checks?.[0]?.severity).toBe(
      'blocking',
    );
    expect(DEFAULT_TREE_MANIFEST.sectionTypes.overview?.checks?.[0]?.kind).toBe(
      'block_filled',
    );
  });

  it('keeps the blank section empty, review-free, and add-any at the root', () => {
    const blank = BLANK_TREE_MANIFEST;
    expect(blank.sectionTypes.section?.blocks).toEqual([]);
    expect(blank.sectionTypes.section?.checks).toEqual([]);
    expect(blank.tree.root.type).toBe('section');
    expect(blank.tree.root.children).toEqual([]);
  });

  it('declares the structured overview, details, and initial selection', () => {
    const defaults = DEFAULT_TREE_MANIFEST;
    expect(defaults.sectionTypes.overview?.blocks?.map((block) => block.key)).toEqual([
      'summary',
    ]);
    expect(defaults.sectionTypes.details?.review).toBe('optional');
    expect(defaults.sectionTypes.details?.blocks?.[0]?.table?.columns).toEqual([
      'Item',
      'Owner',
    ]);
    expect(defaults.sectionTypes.details?.checks?.[0]).toMatchObject({
      kind: 'table_min_rows',
      min: 1,
    });
    expect(defaults.tree.root.authoring?.addChildren).toEqual(['details']);
    expect(defaults.tree.root.children?.map((child) => [
      child.key,
      child.authoring?.presence,
      child.authoring?.initial,
    ])).toEqual([
      ['overview', 'required', undefined],
      ['details', 'optional', 'omitted'],
    ]);
  });

  it('is stable under its own canonical validator', () => {
    expect(parseTreeTemplateManifest(structuredClone(BLANK_TREE_MANIFEST))).toEqual(
      BLANK_TREE_MANIFEST,
    );
    expect(parseTreeTemplateManifest(structuredClone(DEFAULT_TREE_MANIFEST))).toEqual(
      DEFAULT_TREE_MANIFEST,
    );
  });
});

describe('readDefaultTreeTemplate', () => {
  it('uses exactly the blank tree when unset or blank', () => {
    expect(readDefaultTreeTemplate()).toEqual(BLANK_TREE);
    expect(readDefaultTreeTemplate('')).toEqual(BLANK_TREE);
    expect(readDefaultTreeTemplate('   ')).toEqual(BLANK_TREE);
  });

  it('accepts exactly two-key JSON with a non-blank id and exact SemVer', () => {
    expect(readDefaultTreeTemplate('{"id":"acme/project-brief","version":"1.0.0"}')).toEqual({
      id: 'acme/project-brief',
      version: '1.0.0',
    });
  });

  it.each([
    ['not json'],
    ['{}'],
    ['{"id":"acme/x"}'],
    ['{"id":"acme/x","version":"1.0.0","label":{}}'],
    ['{"id":"","version":"1.0.0"}'],
    ['{"id":"acme/x","version":"latest"}'],
    ['{"id":"acme/x","version":"1.x"}'],
  ])('rejects the invalid configuration %j', (value) => {
    expect(() => readDefaultTreeTemplate(value)).toThrow(
      /FLOWDOC_DEFAULT_TREE_TEMPLATE/,
    );
  });
});

describe('ensureBuiltInTreeTemplates', () => {
  it('publishes blank and structured trees deployment-scoped', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: [treeRow(BLANK_TREE_MANIFEST)]})
      .mockResolvedValueOnce({rows: [treeRow(DEFAULT_TREE_MANIFEST)]});

    const result = await ensureBuiltInTreeTemplates();

    expect(result.blankTree.templateId).toBe(BLANK_TREE.id);
    expect(result.defaultTree.templateId).toBe(DEFAULT_TREE_MANIFEST.id);
    expect(result.defaultTree.scope).toBe('deployment');
    expect(mocks.query).toHaveBeenCalledTimes(2);
    const [, firstParams] = mocks.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(firstParams).toEqual([
      BLANK_TREE.id,
      BLANK_TREE.version,
      'deployment',
      null,
      JSON.stringify(BLANK_TREE_MANIFEST.label),
      JSON.stringify(BLANK_TREE_MANIFEST),
      templateManifestHash(BLANK_TREE_MANIFEST),
      null,
    ]);
  });

  it('is idempotent when both rows already hold the identical manifest', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [treeRow(BLANK_TREE_MANIFEST)]})
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [treeRow(DEFAULT_TREE_MANIFEST)]});

    const result = await ensureBuiltInTreeTemplates();

    expect(mocks.query).toHaveBeenCalledTimes(4);
    expect(result.defaultTree.manifestHash).toBe(
      templateManifestHash(DEFAULT_TREE_MANIFEST),
    );
  });

  it('fails closed when a stored built-in row no longer matches its hash', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({
        rows: [treeRow(BLANK_TREE_MANIFEST, {manifest_hash: 'stale-hash'})],
      });

    await expect(ensureBuiltInTreeTemplates()).rejects.toBeInstanceOf(
      TemplateVersionExists,
    );
  });

  it('fails closed when a stored built-in manifest was tampered with', async () => {
    const tampered = structuredClone(BLANK_TREE_MANIFEST);
    tampered.label = {en: 'Tampered'};
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({
        rows: [
          treeRow(tampered, {
            manifest_hash: templateManifestHash(BLANK_TREE_MANIFEST),
          }),
        ],
      });

    await expect(ensureBuiltInTreeTemplates()).rejects.toBeInstanceOf(
      TemplateVersionExists,
    );
  });
});

describe('verifyDefaultTreeTemplate', () => {
  const customRef = {id: 'acme/custom-tree', version: '1.2.3'};

  function customManifest(): TreeTemplateManifest {
    return {
      ...structuredClone(DEFAULT_TREE_MANIFEST),
      id: customRef.id,
      version: customRef.version,
    };
  }

  it('accepts an exact published deployment-scoped schema 1 row', async () => {
    mocks.query.mockResolvedValueOnce({rows: [treeRow(customManifest())]});

    const record = await verifyDefaultTreeTemplate({ref: customRef});

    expect(record.templateId).toBe(customRef.id);
    const [sql, params] = mocks.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain("scope = 'deployment'");
    expect(sql).toContain('status = ANY($3)');
    expect(params).toEqual([customRef.id, customRef.version, ['published']]);
  });

  it('rejects a missing configured default without any fallback lookup', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});
    await expect(verifyDefaultTreeTemplate({ref: customRef})).rejects.toBeInstanceOf(
      DefaultTreeTemplateUnavailable,
    );
    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['deprecated', {status: 'deprecated'}, /deprecated/],
    ['bucket-scoped', {scope: 'bucket', bucket: 'acme'}, /deployment/],
  ])('rejects a %s configured default', async (_label, overrides, message) => {
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(customManifest(), overrides)],
    });
    await expect(verifyDefaultTreeTemplate({ref: customRef})).rejects.toThrow(message);
  });

  it('rejects a schema-3 or wrong-kind configured default', async () => {
    const legacy = {...structuredClone(DEFAULT_TREE_MANIFEST), schema: 3};
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(legacy as unknown as TreeTemplateManifest, {
          template_id: customRef.id,
          version: customRef.version,
          manifest_hash: templateManifestHash(legacy as never),
        }),
      ],
    });
    await expect(verifyDefaultTreeTemplate({ref: customRef})).rejects.toThrow(
      /schema-1/,
    );
  });

  it('rejects a stored hash mismatch and a mismatched manifest identity', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(customManifest(), {manifest_hash: 'deadbeef'})],
    });
    await expect(verifyDefaultTreeTemplate({ref: customRef})).rejects.toThrow(/hash/);

    const swapped = {
      ...structuredClone(DEFAULT_TREE_MANIFEST),
      id: 'acme/other-tree',
      version: '9.9.9',
    };
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(swapped, {
          template_id: customRef.id,
          version: customRef.version,
          manifest_hash: templateManifestHash(swapped),
        }),
      ],
    });
    await expect(verifyDefaultTreeTemplate({ref: customRef})).rejects.toThrow(
      /identity/,
    );
  });

  it('rejects a stored manifest that fails standalone validation', async () => {
    const broken = structuredClone(DEFAULT_TREE_MANIFEST);
    delete (broken.sectionTypes.overview as {review?: unknown}).review;
    broken.workflow = undefined;
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(broken as TreeTemplateManifest, {
          template_id: customRef.id,
          version: customRef.version,
          manifest_hash: templateManifestHash(broken),
        }),
      ],
    });
    await expect(verifyDefaultTreeTemplate({ref: customRef})).rejects.toBeInstanceOf(
      DefaultTreeTemplateUnavailable,
    );
  });

  it('returns the record unchanged for successful verification', async () => {
    const row = treeRow(customManifest());
    mocks.query.mockResolvedValueOnce({rows: [row]});
    const record: TemplateRecord = await verifyDefaultTreeTemplate({ref: customRef});
    expect(record.manifestHash).toBe(templateManifestHash(customManifest()));
  });
});
