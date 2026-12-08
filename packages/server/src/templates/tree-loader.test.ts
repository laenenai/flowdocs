import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({query: vi.fn()}));

vi.mock('../db-pool.js', () => ({pool: {query: mocks.query}}));

import {
  loadExactTreeTemplate,
  TreeTemplateHashMismatch,
  TreeTemplateKindMismatch,
  TreeTemplatePinInvalid,
  TreeTemplateUnavailable,
} from './tree-loader.js';
import {
  DEFAULT_TREE_MANIFEST,
  type TreeTemplatePin,
} from './default-tree.js';
import type {TreeTemplateManifest} from './tree-manifest.js';
import type {Schema1DocumentTemplateManifest} from './types.js';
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
    schema_version: 3,
    created_by: null,
    created_at: new Date('2026-12-08T10:00:00.000Z'),
    published_at: new Date('2026-12-08T10:00:00.000Z'),
    ...overrides,
  };
}

function pinFor(manifest: TreeTemplateManifest): TreeTemplatePin {
  return {
    id: manifest.id,
    version: manifest.version,
    manifestHash: templateManifestHash(manifest),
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

describe('loadExactTreeTemplate', () => {
  it('resolves a published row for a new-instance selection', async () => {
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(DEFAULT_TREE_MANIFEST)],
    });

    const result = await loadExactTreeTemplate({
      pin,
      bucket: 'acme',
      selection: 'new-instance',
    });

    expect(result.record.templateId).toBe(pin.id);
    expect(result.record.version).toBe(pin.version);
    expect(result.record.status).toBe('published');
    expect(result.manifest).toEqual(DEFAULT_TREE_MANIFEST);

    const [sql, params] = mocks.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(sql).toContain('status = ANY($3)');
    expect(sql).toMatch(
      /scope = 'deployment' OR \(scope = 'bucket' AND bucket = \$4\)/,
    );
    expect(params).toEqual([
      pin.id,
      pin.version,
      ['published'],
      'acme',
    ]);
  });

  it('resolves a published row for an existing pin', async () => {
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(DEFAULT_TREE_MANIFEST)],
    });

    const result = await loadExactTreeTemplate({
      pin,
      bucket: 'acme',
      selection: 'existing-pin',
    });

    expect(result.record.templateId).toBe(pin.id);
    const params = mocks.query.mock.calls[0] as unknown as [
      string,
      unknown[],
    ];
    expect(params[1]).toEqual([pin.id, pin.version, ['published', 'deprecated'], 'acme']);
  });

  it('resolves a deprecated row for an existing pin only', async () => {
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(DEFAULT_TREE_MANIFEST, {status: 'deprecated'})],
    });

    const result = await loadExactTreeTemplate({
      pin,
      bucket: 'acme',
      selection: 'existing-pin',
    });
    expect(result.record.status).toBe('deprecated');

    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(DEFAULT_TREE_MANIFEST, {status: 'deprecated'})],
    });
    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'new-instance'}),
    ).rejects.toBeInstanceOf(TreeTemplateUnavailable);
  });

  it('rejects a missing pin without any fallback lookup', async () => {
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    mocks.query.mockResolvedValue({rows: []});

    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'new-instance'}),
    ).rejects.toBeInstanceOf(TreeTemplateUnavailable);
    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'existing-pin'}),
    ).rejects.toBeInstanceOf(TreeTemplateUnavailable);

    // Exactly one exact lookup per call: never latest, another version,
    // another manifest, or the configured default.
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });

  it('rejects a row from the wrong scope for the caller bucket', async () => {
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(DEFAULT_TREE_MANIFEST, {scope: 'bucket', bucket: 'other'})],
    });

    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'new-instance'}),
    ).rejects.toBeInstanceOf(TreeTemplateUnavailable);
  });

  it('rejects a pinned hash that does not match the registry row', async () => {
    const manifest = structuredClone(DEFAULT_TREE_MANIFEST);
    const pin: TreeTemplatePin = {
      id: manifest.id,
      version: manifest.version,
      manifestHash: 'deadbeef',
    };
    mocks.query.mockResolvedValueOnce({rows: [treeRow(manifest)]});

    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'existing-pin'}),
    ).rejects.toBeInstanceOf(TreeTemplateHashMismatch);
  });

  it('rejects a registry row whose own manifest no longer matches its hash', async () => {
    const manifest = structuredClone(DEFAULT_TREE_MANIFEST);
    manifest.tree.root.label = {en: 'Tampered'};
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    // The stored manifest_hash still describes the untampered manifest.
    mocks.query.mockResolvedValueOnce({
      rows: [treeRow(manifest, {manifest_hash: pin.manifestHash})],
    });

    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'existing-pin'}),
    ).rejects.toBeInstanceOf(TreeTemplateHashMismatch);
  });

  it('rejects a wrong-kind row carrying a document manifest', async () => {
    const document = documentManifest();
    const pin: TreeTemplatePin = {
      id: document.id,
      version: document.version,
      manifestHash: templateManifestHash(document),
    };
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
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'existing-pin'}),
    ).rejects.toBeInstanceOf(TreeTemplateKindMismatch);
  });

  it('rejects a row whose stored manifest is not a schema-3 tree', async () => {
    const document = documentManifest();
    const pin: TreeTemplatePin = {
      id: document.id,
      version: document.version,
      manifestHash: templateManifestHash(document),
    };
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(DEFAULT_TREE_MANIFEST, {
          template_id: document.id,
          version: document.version,
          manifest: document,
          manifest_hash: templateManifestHash(document),
          schema_version: 3,
        }),
      ],
    });

    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'existing-pin'}),
    ).rejects.toBeInstanceOf(TreeTemplateKindMismatch);
  });

  it('rejects a row whose swapped manifest fails the pinned hash binding', async () => {
    const swapped = {
      ...structuredClone(DEFAULT_TREE_MANIFEST),
      id: 'acme/other-tree',
      version: '9.9.9',
    };
    const pin = pinFor(DEFAULT_TREE_MANIFEST);
    mocks.query.mockResolvedValueOnce({
      rows: [
        treeRow(swapped, {
          template_id: pin.id,
          version: pin.version,
          manifest_hash: templateManifestHash(swapped),
        }),
      ],
    });

    // The pin names the default manifest's hash; a row holding a different
    // identity cannot match it, so the pin never resolves a swapped manifest.
    await expect(
      loadExactTreeTemplate({pin, bucket: 'acme', selection: 'existing-pin'}),
    ).rejects.toBeInstanceOf(TreeTemplateHashMismatch);
  });

  it.each(['latest', '*', '1.x', '1.*.*', '^1.0.0', '1.0.0-beta', '1.0'])(
    'rejects the pin version %j before any lookup',
    async (version) => {
      const pin: TreeTemplatePin = {
        id: DEFAULT_TREE_MANIFEST.id,
        version,
        manifestHash: templateManifestHash(DEFAULT_TREE_MANIFEST),
      };
      await expect(
        loadExactTreeTemplate({pin, bucket: 'acme', selection: 'new-instance'}),
      ).rejects.toBeInstanceOf(TreeTemplatePinInvalid);
      expect(mocks.query).not.toHaveBeenCalled();
    },
  );

  it('rejects a blank pin id or missing hash before any lookup', async () => {
    await expect(
      loadExactTreeTemplate({
        pin: {id: '   ', version: '1.0.0', manifestHash: 'a'.repeat(64)},
        bucket: 'acme',
        selection: 'new-instance',
      }),
    ).rejects.toBeInstanceOf(TreeTemplatePinInvalid);
    await expect(
      loadExactTreeTemplate({
        pin: {id: 'acme/x', version: '1.0.0', manifestHash: ''},
        bucket: 'acme',
        selection: 'new-instance',
      }),
    ).rejects.toBeInstanceOf(TreeTemplatePinInvalid);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('uses the injected client instead of the shared pool', async () => {
    const db = {
      query: vi
        .fn()
        .mockResolvedValue({rows: [treeRow(DEFAULT_TREE_MANIFEST)]}),
    };
    const pin = pinFor(DEFAULT_TREE_MANIFEST);

    const result = await loadExactTreeTemplate({
      pin,
      bucket: 'acme',
      selection: 'new-instance',
      db,
    });

    expect(db.query).toHaveBeenCalledTimes(1);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(result.record.templateId).toBe(pin.id);
  });

  it('keeps resolving the exact pinned version after a newer default publishes', async () => {
    const v1 = structuredClone(DEFAULT_TREE_MANIFEST);
    const pin = pinFor(v1);
    mocks.query.mockResolvedValueOnce({rows: [treeRow(v1)]});
    const first = await loadExactTreeTemplate({
      pin,
      bucket: 'acme',
      selection: 'existing-pin',
    });
    expect(first.record.version).toBe('1.0.0');

    // A newer published default version changes nothing about the pin.
    mocks.query.mockResolvedValueOnce({rows: [treeRow(v1)]});
    const second = await loadExactTreeTemplate({
      pin,
      bucket: 'acme',
      selection: 'existing-pin',
    });
    const [, params] = mocks.query.mock.calls[1] as unknown as [
      string,
      unknown[],
    ];
    expect(params[0]).toBe('flowdoc/default-tree');
    expect(params[1]).toBe('1.0.0');
    expect(second.record.version).toBe('1.0.0');
  });
});
