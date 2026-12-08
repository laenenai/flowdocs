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
import type {
  Schema1DocumentTemplateManifest,
  TemplateManifest,
} from './types.js';
import {templateManifestHash} from './validate.js';

function manifest(
  overrides: Partial<Schema1DocumentTemplateManifest> = {},
): TemplateManifest {
  return {
    schema: 1,
    id: 'controlled-policy',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Controlled policy', ar: 'سياسة مضبوطة'},
    approval: {mode: 'single', role: 'reviewer'},
    blocks: [
      {
        key: 'purpose',
        type: 'heading',
        level: 1,
        label: {en: 'Purpose'},
        required: true,
        instructions: {en: 'State why this policy exists.'},
      },
      {
        key: 'appendix',
        type: 'paragraph',
        label: {en: 'Appendix'},
        required: false,
      },
    ],
    checks: [],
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
    schema_version: 1,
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
  it('inserts a published row with the manifest hash', async () => {
    const value = manifest();
    mocks.query.mockResolvedValueOnce({rows: [row()]});

    const record = await publishTemplate({
      manifest: value,
      scope: 'bucket',
      bucket: 'acme',
      createdBy: 'ops',
    });

    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain(
      'ON CONFLICT (template_id, version) DO NOTHING',
    );
    expect(sql).toContain('RETURNING');
    expect(sql).toContain("'published'");
    expect(params).toEqual([
      value.id,
      value.version,
      'bucket',
      'acme',
      JSON.stringify(value.label),
      JSON.stringify(value),
      templateManifestHash(value),
      value.schema,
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
      schemaVersion: 1,
      createdBy: 'ops',
      createdAt: '2026-12-06T10:00:00.000Z',
      publishedAt: '2026-12-06T10:00:00.000Z',
    });
  });

  it('stores deployment templates with a null bucket', async () => {
    const value = manifest({id: 'deployment-policy'});
    mocks.query.mockResolvedValueOnce({
      rows: [
        row({
          bucket: null,
          scope: 'deployment',
          template_id: value.id,
          manifest: value,
          label: value.label,
        }),
      ],
    });

    const record = await publishTemplate({
      manifest: value,
      scope: 'deployment',
    });

    const params = mocks.query.mock.calls[0]![1] as unknown[];
    expect(params[3]).toBeNull();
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
      publishTemplate({
        manifest: manifest(),
        scope: 'bucket',
        bucket: 'acme',
      }),
    ).rejects.toBeInstanceOf(TemplateVersionExists);
  });

  it('rejects a same-hash republish into a different bucket', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({rows: [row({bucket: 'other'})]});

    await expect(
      publishTemplate({
        manifest: manifest(),
        scope: 'bucket',
        bucket: 'acme',
      }),
    ).rejects.toBeInstanceOf(TemplateVersionConflict);
  });

  it('rejects a same-hash republish from deployment into a bucket', async () => {
    mocks.query
      .mockResolvedValueOnce({rows: []})
      .mockResolvedValueOnce({
        rows: [row({bucket: null, scope: 'deployment'})],
      });

    await expect(
      publishTemplate({
        manifest: manifest(),
        scope: 'bucket',
        bucket: 'acme',
      }),
    ).rejects.toBeInstanceOf(TemplateVersionConflict);
  });

  it.each(['draft', 'deprecated'] as const)(
    'rejects republishing over an existing %s row',
    async (status) => {
      mocks.query
        .mockResolvedValueOnce({rows: []})
        .mockResolvedValueOnce({rows: [row({status})]});

      await expect(
        publishTemplate({
          manifest: manifest(),
          scope: 'bucket',
          bucket: 'acme',
        }),
      ).rejects.toBeInstanceOf(TemplateVersionConflict);
    },
  );

  it('requires a bucket for bucket-scoped templates', async () => {
    await expect(
      publishTemplate({manifest: manifest(), scope: 'bucket'}),
    ).rejects.toThrow(/bucket/i);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('rejects a bucket on deployment-scoped templates', async () => {
    await expect(
      publishTemplate({
        manifest: manifest(),
        scope: 'deployment',
        bucket: 'acme',
      }),
    ).rejects.toThrow(/deployment/i);
    expect(mocks.query).not.toHaveBeenCalled();
  });
});

describe('getTemplate', () => {
  it('returns a deployment template to any bucket', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [row({bucket: null, scope: 'deployment'})],
    });

    const record = await getTemplate('controlled-policy', '1.0.0', {
      bucket: 'acme',
    });

    expect(record?.scope).toBe('deployment');
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'published'");
    expect(sql).toMatch(
      /scope = 'deployment' OR \(scope = 'bucket' AND bucket = \$3\)/,
    );
    expect(params).toEqual(['controlled-policy', '1.0.0', 'acme']);
  });

  it('returns a template owned by the caller bucket', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});

    const record = await getTemplate('controlled-policy', '1.0.0', {
      bucket: 'acme',
    });

    expect(record?.bucket).toBe('acme');
  });

  it('returns null when no row is visible from the caller bucket', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});

    await expect(
      getTemplate('controlled-policy', '1.0.0', {bucket: 'other'}),
    ).resolves.toBeNull();
  });
});

describe('listTemplates', () => {
  it('lists published deployment and caller-bucket rows only', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [row(), row({bucket: null, scope: 'deployment'})],
    });

    const records = await listTemplates({bucket: 'acme'});

    expect(records).toHaveLength(2);
    expect(records.map((record) => record.scope)).toEqual([
      'bucket',
      'deployment',
    ]);
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'published'");
    expect(sql).toMatch(
      /scope = 'deployment' OR \(scope = 'bucket' AND bucket = \$1\)/,
    );
    expect(params).toEqual(['acme']);
  });
});

describe('latestPublishedVersion', () => {
  it('picks the highest SemVer rather than query order or published_at', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [
        {status: 'published', version: '1.9.0'},
        {status: 'published', version: '1.10.0'},
        {status: 'published', version: '1.2.3'},
      ],
    });

    await expect(
      latestPublishedVersion('controlled-policy', {bucket: 'acme'}),
    ).resolves.toBe('1.10.0');
  });

  it('scopes versions to deployment or the caller bucket', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});

    await latestPublishedVersion('controlled-policy', {bucket: 'acme'});

    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(
      /scope = 'deployment' OR \(scope = 'bucket' AND bucket = \$2\)/,
    );
    expect(params).toEqual(['controlled-policy', 'acme']);
  });

  it('excludes deprecated versions', async () => {
    mocks.query.mockResolvedValueOnce({
      rows: [
        {status: 'deprecated', version: '2.0.0'},
        {status: 'published', version: '1.5.0'},
      ],
    });

    const result = await latestPublishedVersion('controlled-policy', {
      bucket: 'acme',
    });

    const [sql] = mocks.query.mock.calls[0] as [string];
    expect(sql).toContain("status = 'published'");
    expect(result).toBe('1.5.0');
  });

  it('returns null when there is no published version', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});

    await expect(
      latestPublishedVersion('controlled-policy', {bucket: 'acme'}),
    ).resolves.toBeNull();
  });
});

describe('getExactTemplate', () => {
  it('reads an exact version in the requested lifecycle states', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});

    const record = await getExactTemplate('controlled-policy', '1.0.0', {
      statuses: ['published', 'deprecated'],
    });

    expect(record?.templateId).toBe('controlled-policy');
    expect(record?.version).toBe('1.0.0');
    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('status = ANY($3)');
    expect(sql).toContain("scope = 'deployment'");
    expect(sql).not.toContain('bucket = $4');
    expect(params).toEqual([
      'controlled-policy',
      '1.0.0',
      ['published', 'deprecated'],
    ]);
  });

  it('never resolves latest and requires the exact id and version', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});

    await expect(
      getExactTemplate('controlled-policy', '2.0.0', {statuses: ['published']}),
    ).resolves.toBeNull();

    const [sql] = mocks.query.mock.calls[0] as [string];
    expect(sql).toContain('template_id = $1');
    expect(sql).toContain('version = $2');
    expect(sql).not.toMatch(/order by|sort/i);
  });

  it('scopes bucket lookups to deployment or the caller bucket', async () => {
    mocks.query.mockResolvedValueOnce({rows: [row()]});

    await getExactTemplate('controlled-policy', '1.0.0', {
      bucket: 'acme',
      statuses: ['published'],
    });

    const [sql, params] = mocks.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(
      /scope = 'deployment' OR \(scope = 'bucket' AND bucket = \$4\)/,
    );
    expect(params).toEqual([
      'controlled-policy',
      '1.0.0',
      ['published'],
      'acme',
    ]);
  });

  it('returns null when no row matches', async () => {
    mocks.query.mockResolvedValueOnce({rows: []});

    await expect(
      getExactTemplate('controlled-policy', '9.9.9', {statuses: ['published']}),
    ).resolves.toBeNull();
  });

  it('requires at least one lifecycle state', async () => {
    await expect(
      getExactTemplate('controlled-policy', '1.0.0', {statuses: []}),
    ).rejects.toThrow(/status/i);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('uses the injected client instead of the shared pool', async () => {
    const db = {query: vi.fn().mockResolvedValue({rows: [row()]})};

    await getExactTemplate('controlled-policy', '1.0.0', {
      statuses: ['published'],
      db,
    });

    expect(db.query).toHaveBeenCalledTimes(1);
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
