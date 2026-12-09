import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({pool: {query: mocks.query}}));

import {
  TemplateVersionConflict,
  TemplateVersionExists,
  getExactTemplate,
  getTemplate,
  latestPublishedVersion,
  listTemplates,
  publishTemplate,
} from './db.js';
import type {TemplateManifest} from './types.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import {templateManifestHash} from './validate.js';

const OWNER = ['read', 'comment', 'edit', 'review', 'manage_tree'] as const;

function manifest(overrides: Partial<TreeTemplateManifest> = {}): TreeTemplateManifest {
  return {
    schema: 1,
    kind: 'tree',
    id: 'acme/tree',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Tree', ar: 'شجرة'},
    acl: {
      owner: {label: {en: 'Owner'}, capabilities: [...OWNER]},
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
      section: {
        label: {en: 'Section'},
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'section',
        label: {en: 'Tree'},
        authoring: {
          presence: 'required',
          removal: 'forbid',
          addChildren: 'any',
          minChildren: 0,
          maxChildren: null,
          renamable: true,
          movable: {reorder: false, reparent: false},
        },
        children: [],
      },
    },
    ...overrides,
  };
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const value = manifest();
  return {
    template_id: value.id,
    version: value.version,
    scope: 'bucket',
    bucket: 'acme',
    status: 'published',
    label: value.label,
    manifest: value,
    manifest_hash: templateManifestHash(value),
    created_by: 'ops',
    created_at: new Date('2026-12-06T10:00:00.000Z'),
    published_at: new Date('2026-12-06T10:00:00.000Z'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe('publishTemplate', () => {
  it('inserts a published tree row without a schema version column', async () => {
    const value = manifest();
    mocks.query.mockResolvedValueOnce({rows: [row()]});

    const record = await publishTemplate({
      manifest: value,
      scope: 'bucket',
      bucket: 'acme',
      createdBy: 'ops',
    });

    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON CONFLICT (template_id, version) DO NOTHING');
    expect(sql).toContain('RETURNING');
    expect(sql).not.toContain('schema_version');
    expect(params).toEqual([
      value.id,
      value.version,
      'bucket',
      'acme',
      JSON.stringify(value.label),
      JSON.stringify(value),
      templateManifestHash(value),
      'ops',
    ]);
    expect(record).toEqual({
      templateId: value.id,
      version: value.version,
      scope: 'bucket',
      bucket: 'acme',
      status: 'published',
      label: value.label,
      manifest: value,
      manifestHash: templateManifestHash(value),
      createdBy: 'ops',
      createdAt: '2026-12-06T10:00:00.000Z',
      publishedAt: '2026-12-06T10:00:00.000Z',
    });
    expect(record).not.toHaveProperty('schemaVersion');
  });

  it('rejects a schema 3 manifest before touching the database', async () => {
    const document = {schema: 3, kind: 'tree'} as unknown as TemplateManifest;
    await expect(
      publishTemplate({manifest: document, scope: 'deployment'}),
    ).rejects.toThrow(/schema 1 kind tree/);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('rejects a document template before touching the database', async () => {
    const document = {schema: 1, blocks: [], checks: []} as unknown as TemplateManifest;
    await expect(
      publishTemplate({manifest: document, scope: 'deployment'}),
    ).rejects.toThrow(/schema 1 kind tree/);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('stores deployment templates with a null bucket', async () => {
    const value = manifest({id: 'deployment-tree'});
    mocks.query.mockResolvedValueOnce({
      rows: [row({bucket: null, scope: 'deployment', template_id: value.id, manifest: value})],
    });

    const record = await publishTemplate({manifest: value, scope: 'deployment'});

    expect(mocks.query.mock.calls[0]![1]).toContain(null);
    expect(record.bucket).toBeNull();
    expect(record.scope).toBe('deployment');
  });

  it('is idempotent when the same version is republished unchanged', async () => {
    const value = manifest();
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [row()]});

    const record = await publishTemplate({
      manifest: value,
      scope: 'bucket',
      bucket: 'acme',
    });

    expect(record.version).toBe('1.0.0');
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(mocks.query.mock.calls[1]![0]).toContain(
      'WHERE template_id = $1 AND version = $2',
    );
  });

  it('rejects republishing the same version with a different hash', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [row({manifest_hash: 'stale-hash'})]});

    await expect(
      publishTemplate({manifest: manifest(), scope: 'bucket', bucket: 'acme'}),
    ).rejects.toBeInstanceOf(TemplateVersionExists);
  });

  it('rejects a same-hash republish into a different bucket', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [row({bucket: 'other'})]});

    await expect(
      publishTemplate({manifest: manifest(), scope: 'bucket', bucket: 'acme'}),
    ).rejects.toBeInstanceOf(TemplateVersionConflict);
  });
});

describe('listTemplates', () => {
  it('filters the registry to tree rows', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});
    const records = await listTemplates({bucket: 'acme'});
    const sql = mocks.query.mock.calls[0]![0] as string;
    expect(sql).toContain("manifest->>'kind' = 'tree'");
    expect(records).toHaveLength(1);
  });
});

describe('template reads', () => {
  it('reads one published bucket-visible version', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});
    const record = await getTemplate('acme/tree', '1.0.0', {bucket: 'acme'});
    expect(record?.templateId).toBe('acme/tree');
  });

  it('reads an exact version only in the requested lifecycle states', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});
    const record = await getExactTemplate('acme/tree', '1.0.0', {
      statuses: ['published'],
    });
    expect(record?.version).toBe('1.0.0');
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('status = ANY($3)');
    expect(sql).toContain("scope = 'deployment'");
    expect(params).toEqual(['acme/tree', '1.0.0', ['published']]);
  });

  it('returns the highest published SemVer rather than insertion order', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [
        {version: '1.2.0', status: 'published'},
        {version: '1.10.0', status: 'published'},
        {version: '2.0.0', status: 'deprecated'},
      ],
    });
    await expect(latestPublishedVersion('acme/tree', {bucket: 'acme'})).resolves.toBe(
      '1.10.0',
    );
  });
});
