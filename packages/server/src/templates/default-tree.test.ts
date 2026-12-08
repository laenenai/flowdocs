import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({pool: {query: mocks.query}}));

import {
  BUILT_IN_DEFAULT_TREE,
  DEFAULT_TREE_MANIFEST,
  DefaultTreeTemplateUnavailable,
  OWNER_ONLY_MIGRATION_TREE,
  OWNER_ONLY_MIGRATION_TREE_MANIFEST,
  ensureBuiltInTreeTemplates,
  readDefaultTreeTemplate,
  verifyDefaultTreeTemplate,
} from './default-tree.js';
import {TemplateVersionExists} from './db.js';
import {parseTreeTemplateManifest} from './tree-manifest.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import type {Schema1DocumentTemplateManifest, TemplateRecord} from './types.js';
import {templateManifestHash} from './validate.js';

const OWNER_CAPABILITIES = [
  'read',
  'comment',
  'edit',
  'review',
  'manage_tree',
] as const;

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
    schema_version: 3,
    created_by: null,
    created_at: new Date('2026-12-08T10:00:00.000Z'),
    published_at: new Date('2026-12-08T10:00:00.000Z'),
    ...overrides,
  };
}

function documentManifest(): Schema1DocumentTemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [],
    checks: [],
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('built-in identities', () => {
  it('is exactly flowdoc/default-tree@1.0.0', () => {
    expect(BUILT_IN_DEFAULT_TREE).toEqual({
      id: 'flowdoc/default-tree',
      version: '1.0.0',
    });
  });

  it('is exactly flowdoc/owner-only-migration-tree@1.0.0', () => {
    expect(OWNER_ONLY_MIGRATION_TREE).toEqual({
      id: 'flowdoc/owner-only-migration-tree',
      version: '1.0.0',
    });
  });

  it('uses the tree identity, never the rejected -template alias', () => {
    expect(OWNER_ONLY_MIGRATION_TREE.id).not.toBe(
      'flowdoc/owner-only-migration-template',
    );
    expect(OWNER_ONLY_MIGRATION_TREE.id.endsWith('-tree')).toBe(true);
  });
});

describe('DEFAULT_TREE_MANIFEST', () => {
  it('matches the built-in identity as a standalone schema-3 tree', () => {
    expect(DEFAULT_TREE_MANIFEST.schema).toBe(3);
    expect(DEFAULT_TREE_MANIFEST.kind).toBe('tree');
    expect(DEFAULT_TREE_MANIFEST.id).toBe(BUILT_IN_DEFAULT_TREE.id);
    expect(DEFAULT_TREE_MANIFEST.version).toBe(BUILT_IN_DEFAULT_TREE.version);
  });

  it('declares exactly the five baseline roles with their capabilities', () => {
    expect(Object.keys(DEFAULT_TREE_MANIFEST.acl).sort()).toEqual([
      'commenter',
      'editor',
      'owner',
      'reviewer',
      'viewer',
    ]);
    expect(DEFAULT_TREE_MANIFEST.acl.owner!.capabilities).toEqual([
      ...OWNER_CAPABILITIES,
    ]);
    expect(DEFAULT_TREE_MANIFEST.acl.owner!.label).toEqual({en: 'Owner'});
    expect(DEFAULT_TREE_MANIFEST.acl.editor!.capabilities).toEqual([
      'read',
      'comment',
      'edit',
    ]);
    expect(DEFAULT_TREE_MANIFEST.acl.viewer!.capabilities).toEqual(['read']);
    expect(DEFAULT_TREE_MANIFEST.acl.commenter!.capabilities).toEqual([
      'read',
      'comment',
    ]);
    expect(DEFAULT_TREE_MANIFEST.acl.reviewer!.capabilities).toEqual([
      'read',
      'comment',
      'review',
    ]);
    for (const role of Object.values(DEFAULT_TREE_MANIFEST.acl)) {
      if (role !== DEFAULT_TREE_MANIFEST.acl.owner) {
        expect(role.capabilities).not.toContain('manage_tree');
      }
    }
  });

  it('allows add-any, rename, move, and subtree removal by default', () => {
    expect(DEFAULT_TREE_MANIFEST.authoring).toEqual({
      presence: 'optional',
      removal: 'subtree',
      addChildren: 'any',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: true, reparent: true},
    });
  });

  it('keeps the root required and immovable', () => {
    const root = DEFAULT_TREE_MANIFEST.tree.root;
    expect(root.key).toBe('root');
    expect(root.type).toBe('document');
    expect(root.children).toEqual([]);
    expect(root.authoring).toEqual({
      presence: 'required',
      removal: 'forbid',
      addChildren: 'any',
      minChildren: 0,
      maxChildren: null,
      renamable: true,
      movable: {reorder: false, reparent: false},
    });
  });

  it('declares the document section type and matching legacy mapping', () => {
    expect(Object.keys(DEFAULT_TREE_MANIFEST.sectionTypes)).toEqual([
      'document',
    ]);
    expect(DEFAULT_TREE_MANIFEST.sectionTypes.document!.content).toEqual({
      kind: 'document',
    });
    expect(DEFAULT_TREE_MANIFEST.legacyMigration).toEqual({
      rootPlacement: 'root',
      sectionType: 'document',
    });
  });

  it('is stable under its own canonical validator', () => {
    expect(
      parseTreeTemplateManifest(structuredClone(DEFAULT_TREE_MANIFEST)),
    ).toEqual(DEFAULT_TREE_MANIFEST);
  });
});

describe('OWNER_ONLY_MIGRATION_TREE_MANIFEST', () => {
  it('carries exactly one complete owner entry and no other role', () => {
    expect(Object.keys(OWNER_ONLY_MIGRATION_TREE_MANIFEST.acl)).toEqual([
      'owner',
    ]);
    expect(OWNER_ONLY_MIGRATION_TREE_MANIFEST.acl.owner!.capabilities).toEqual([
      ...OWNER_CAPABILITIES,
    ]);
  });

  it('matches the built-in identity with the equivalent structural baseline', () => {
    expect(OWNER_ONLY_MIGRATION_TREE_MANIFEST.id).toBe(
      OWNER_ONLY_MIGRATION_TREE.id,
    );
    expect(OWNER_ONLY_MIGRATION_TREE_MANIFEST.version).toBe(
      OWNER_ONLY_MIGRATION_TREE.version,
    );
    expect(OWNER_ONLY_MIGRATION_TREE_MANIFEST.authoring).toEqual(
      DEFAULT_TREE_MANIFEST.authoring,
    );
  });

  it('keeps the required immovable root, document type, and legacy mapping', () => {
    const root = OWNER_ONLY_MIGRATION_TREE_MANIFEST.tree.root;
    expect(root.key).toBe('root');
    expect(root.type).toBe('document');
    expect(root.authoring).toEqual(DEFAULT_TREE_MANIFEST.tree.root.authoring);
    expect(Object.keys(OWNER_ONLY_MIGRATION_TREE_MANIFEST.sectionTypes)).toEqual(
      ['document'],
    );
    expect(
      OWNER_ONLY_MIGRATION_TREE_MANIFEST.sectionTypes.document!.content,
    ).toEqual({kind: 'document'});
    expect(OWNER_ONLY_MIGRATION_TREE_MANIFEST.legacyMigration).toEqual({
      rootPlacement: 'root',
      sectionType: 'document',
    });
  });
});

describe('readDefaultTreeTemplate', () => {
  it('uses exactly the built-in default when unset or blank', () => {
    expect(readDefaultTreeTemplate()).toEqual({
      id: 'flowdoc/default-tree',
      version: '1.0.0',
    });
    expect(readDefaultTreeTemplate('')).toEqual({
      id: 'flowdoc/default-tree',
      version: '1.0.0',
    });
    expect(readDefaultTreeTemplate('   ')).toEqual({
      id: 'flowdoc/default-tree',
      version: '1.0.0',
    });
  });

  it('accepts exactly two-key JSON with a non-blank id and exact SemVer', () => {
    expect(
      readDefaultTreeTemplate(
        '{"id":"acme/project-brief","version":"1.0.0"}',
      ),
    ).toEqual({id: 'acme/project-brief', version: '1.0.0'});
    expect(
      readDefaultTreeTemplate('{"version":"2.13.4","id":"acme/x"}'),
    ).toEqual({id: 'acme/x', version: '2.13.4'});
  });

  it.each([
    ['not json'],
    ['{'],
    ['null'],
    ['"flowdoc/default-tree"'],
    ['42'],
    ['[]'],
    ['{}'],
    ['{"id":"acme/x"}'],
    ['{"version":"1.0.0"}'],
    ['{"id":"acme/x","version":"1.0.0","label":{"en":"Extra"}}'],
    ['{"id":"","version":"1.0.0"}'],
    ['{"id":"   ","version":"1.0.0"}'],
    ['{"id":5,"version":"1.0.0"}'],
    ['{"id":"acme/x","version":1}'],
    ['{"id":"acme/x","version":""}'],
    ['{"id":"acme/x","version":"latest"}'],
    ['{"id":"acme/x","version":"*"}'],
    ['{"id":"acme/x","version":"1.x"}'],
    ['{"id":"acme/x","version":"1.*.*"}'],
    ['{"id":"acme/x","version":"^1.0.0"}'],
    ['{"id":"acme/x","version":">=1.0.0"}'],
    ['{"id":"acme/x","version":"1.0.0 - 2.0.0"}'],
    ['{"id":"acme/x","version":"1.0.0-beta"}'],
    ['{"id":"acme/x","version":"1.0"}'],
  ])('rejects the invalid configuration %j', (value) => {
    expect(() => readDefaultTreeTemplate(value)).toThrow(
      /FLOWDOC_DEFAULT_TREE_TEMPLATE/,
    );
  });
});

describe('ensureBuiltInTreeTemplates', () => {
  it('publishes both built-ins deployment-scoped with no bucket', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: [treeRow(DEFAULT_TREE_MANIFEST)]})
      .mockResolvedValueOnce({rows: [treeRow(OWNER_ONLY_MIGRATION_TREE_MANIFEST)]});

    const result = await ensureBuiltInTreeTemplates();

    expect(result.defaultTree.templateId).toBe(BUILT_IN_DEFAULT_TREE.id);
    expect(result.defaultTree.version).toBe(BUILT_IN_DEFAULT_TREE.version);
    expect(result.defaultTree.scope).toBe('deployment');
    expect(result.defaultTree.bucket).toBeNull();
    expect(result.ownerOnlyMigrationTree.templateId).toBe(
      OWNER_ONLY_MIGRATION_TREE.id,
    );
    expect(result.ownerOnlyMigrationTree.version).toBe(
      OWNER_ONLY_MIGRATION_TREE.version,
    );
    expect(result.ownerOnlyMigrationTree.scope).toBe('deployment');

    const [firstSql, firstParams] = mocks.query.mock
      .calls[0] as unknown as [string, unknown[]];
    const [secondSql, secondParams] = mocks.query.mock
      .calls[1] as unknown as [string, unknown[]];
    expect(firstSql).toContain('ON CONFLICT (template_id, version) DO NOTHING');
    expect(firstParams).toEqual([
      BUILT_IN_DEFAULT_TREE.id,
      BUILT_IN_DEFAULT_TREE.version,
      'deployment',
      null,
      JSON.stringify(DEFAULT_TREE_MANIFEST.label),
      JSON.stringify(DEFAULT_TREE_MANIFEST),
      templateManifestHash(DEFAULT_TREE_MANIFEST),
      3,
      null,
    ]);
    expect(secondSql).toContain('ON CONFLICT (template_id, version) DO NOTHING');
    expect(secondParams).toEqual([
      OWNER_ONLY_MIGRATION_TREE.id,
      OWNER_ONLY_MIGRATION_TREE.version,
      'deployment',
      null,
      JSON.stringify(OWNER_ONLY_MIGRATION_TREE_MANIFEST.label),
      JSON.stringify(OWNER_ONLY_MIGRATION_TREE_MANIFEST),
      templateManifestHash(OWNER_ONLY_MIGRATION_TREE_MANIFEST),
      3,
      null,
    ]);
  });

  it('is idempotent when both rows already hold the identical manifest', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [treeRow(DEFAULT_TREE_MANIFEST)]})
      .mockResolvedValueOnce({rows: [treeRow(OWNER_ONLY_MIGRATION_TREE_MANIFEST)]});

    const result = await ensureBuiltInTreeTemplates();

    expect(mocks.query).toHaveBeenCalledTimes(3);
    const secondSql = mocks.query.mock.calls[1] as unknown as [string];
    expect(secondSql[0]).toContain(
      'WHERE template_id = $1 AND version = $2',
    );
    expect(result.defaultTree.manifestHash).toBe(
      templateManifestHash(DEFAULT_TREE_MANIFEST),
    );
    expect(result.ownerOnlyMigrationTree.manifestHash).toBe(
      templateManifestHash(OWNER_ONLY_MIGRATION_TREE_MANIFEST),
    );
  });

  it('fails closed when a stored built-in row no longer matches its hash', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({
        rows: [treeRow(DEFAULT_TREE_MANIFEST, {manifest_hash: 'stale-hash'})],
      });

    await expect(ensureBuiltInTreeTemplates()).rejects.toBeInstanceOf(
      TemplateVersionExists,
    );
  });

  it('fails closed when a stored built-in manifest was tampered but its hash column was not', async () => {
    const tampered = structuredClone(DEFAULT_TREE_MANIFEST);
    tampered.label = {en: 'Tampered'};
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({
        // The row's manifest_hash column still names the built-in hash, so
        // publishTemplate's own comparison cannot see the tampering; the
        // built-in verification must catch the manifest content itself.
        rows: [
          treeRow(tampered, {
            manifest_hash: templateManifestHash(DEFAULT_TREE_MANIFEST),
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

  it('accepts an exact published deployment-scoped schema-3 row', async () => {
    mocks.query.mockResolvedValueOnce({rows: [treeRow(customManifest())]});

    const record = await verifyDefaultTreeTemplate({ref: customRef});

    expect(record.templateId).toBe(customRef.id);
    expect(record.version).toBe(customRef.version);
    expect(record.status).toBe('published');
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

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toBeInstanceOf(DefaultTreeTemplateUnavailable);

    expect(mocks.query).toHaveBeenCalledTimes(1);
  });

  it('rejects a deprecated configured default', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(customManifest(), {status: 'deprecated'})],
    });

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toThrow(/deprecated/);
  });

  it('rejects a draft configured default', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(customManifest(), {status: 'draft'})],
    });

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toBeInstanceOf(DefaultTreeTemplateUnavailable);
  });

  it('rejects a bucket-scoped configured default as not deployment-visible', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(customManifest(), {scope: 'bucket', bucket: 'acme'})],
    });

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toThrow(/deployment/);
  });

  it('rejects a wrong-kind configured default', async () => {
    const document = documentManifest();
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(DEFAULT_TREE_MANIFEST, {
          template_id: document.id,
          version: document.version,
          manifest: document,
          manifest_hash: templateManifestHash(document),
          schema_version: 1,
        }),
      ],
    });

    await expect(
      verifyDefaultTreeTemplate({ref: {id: document.id, version: document.version}}),
    ).rejects.toThrow(/schema-3/);
  });

  it('rejects a configured default whose stored hash does not match its manifest', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(customManifest(), {manifest_hash: 'deadbeef'})],
    });

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toThrow(/hash/);
  });

  it('rejects a configured default whose manifest identity differs from its row', async () => {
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

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toThrow(/identity/);
  });

  it('rejects a configured default whose stored manifest fails standalone validation', async () => {
    const broken = structuredClone(DEFAULT_TREE_MANIFEST) as TreeTemplateManifest;
    delete (broken.acl as Record<string, unknown>).owner;
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(broken, {
          template_id: customRef.id,
          version: customRef.version,
          manifest_hash: templateManifestHash(broken),
        }),
      ],
    });

    await expect(
      verifyDefaultTreeTemplate({ref: customRef}),
    ).rejects.toThrow(DefaultTreeTemplateUnavailable);
  });

  it('returns the record unchanged for successful verification', async () => {
    const row = treeRow(customManifest());
    mocks.query.mockResolvedValueOnce({rows: [row]});

    const record: TemplateRecord = await verifyDefaultTreeTemplate({
      ref: customRef,
    });

    expect(record.manifestHash).toBe(templateManifestHash(customManifest()));
    expect(record.schemaVersion).toBe(3);
  });
});
