import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({getExactTemplate: vi.fn()}));

vi.mock('./db.js', () => ({getExactTemplate: mocks.getExactTemplate}));

import {
  loadExactTreeTemplate,
  TreeTemplateHashMismatch,
  TreeTemplateKindMismatch,
  TreeTemplatePinInvalid,
  TreeTemplateUnavailable,
} from './tree-loader.js';
import {DEFAULT_TREE_MANIFEST, type TreeTemplatePin} from './default-tree.js';
import type {TemplateRecord} from './types.js';
import {templateManifestHash} from './validate.js';

function pin(overrides: Partial<TreeTemplatePin> = {}): TreeTemplatePin {
  return {
    id: DEFAULT_TREE_MANIFEST.id,
    version: DEFAULT_TREE_MANIFEST.version,
    manifestHash: templateManifestHash(DEFAULT_TREE_MANIFEST),
    ...overrides,
  };
}

function record(overrides: Partial<TemplateRecord> = {}): TemplateRecord {
  return {
    bucket: null,
    createdAt: '2026-12-08T10:00:00.000Z',
    createdBy: null,
    label: DEFAULT_TREE_MANIFEST.label,
    manifest: DEFAULT_TREE_MANIFEST,
    manifestHash: templateManifestHash(DEFAULT_TREE_MANIFEST),
    publishedAt: '2026-12-08T10:00:00.000Z',
    scope: 'deployment',
    status: 'published',
    templateId: DEFAULT_TREE_MANIFEST.id,
    version: DEFAULT_TREE_MANIFEST.version,
    ...overrides,
  };
}

describe('loadExactTreeTemplate', () => {
  beforeEach(() => {
    mocks.getExactTemplate.mockReset();
  });

  it('returns the exact pinned published record', async () => {
    mocks.getExactTemplate.mockResolvedValue(record());
    await expect(loadExactTreeTemplate({
      pin: pin(),
      bucket: 'acme',
      selection: 'new-instance',
    })).resolves.toMatchObject({
      record: {templateId: DEFAULT_TREE_MANIFEST.id},
      manifest: {id: DEFAULT_TREE_MANIFEST.id, schema: 1, kind: 'tree'},
    });
    expect(mocks.getExactTemplate).toHaveBeenCalledWith(
      DEFAULT_TREE_MANIFEST.id,
      DEFAULT_TREE_MANIFEST.version,
      expect.objectContaining({
        bucket: 'acme',
        statuses: ['published'],
      }),
    );
  });

  it('rejects an invalid pin before querying the registry', async () => {
    await expect(loadExactTreeTemplate({
      pin: pin({id: ''}),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplatePinInvalid);
    await expect(loadExactTreeTemplate({
      pin: pin({version: 'latest'}),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplatePinInvalid);
    expect(mocks.getExactTemplate).not.toHaveBeenCalled();
  });

  it('rejects a missing row and a deprecated row for a new instance', async () => {
    mocks.getExactTemplate.mockResolvedValue(null);
    await expect(loadExactTreeTemplate({
      pin: pin(),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplateUnavailable);

    mocks.getExactTemplate.mockResolvedValue(record({status: 'deprecated'}));
    await expect(loadExactTreeTemplate({
      pin: pin(),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplateUnavailable);
    await expect(loadExactTreeTemplate({
      pin: pin(),
      bucket: 'acme',
      selection: 'existing-pin',
    })).resolves.toMatchObject({record: {status: 'deprecated'}});
  });

  it('rejects a non-tree manifest, a changed pin hash, and a tampered row hash', async () => {
    mocks.getExactTemplate.mockResolvedValue(record({
      manifest: {schema: 1, kind: 'document'} as never,
    }));
    await expect(loadExactTreeTemplate({
      pin: pin(),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplateKindMismatch);

    mocks.getExactTemplate.mockResolvedValue(record());
    await expect(loadExactTreeTemplate({
      pin: pin({manifestHash: 'other'}),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplateHashMismatch);

    mocks.getExactTemplate.mockResolvedValue(record({manifestHash: 'tampered'}));
    await expect(loadExactTreeTemplate({
      pin: pin({manifestHash: 'tampered'}),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplateHashMismatch);
  });

  it('hides a bucket-scoped row from a different bucket', async () => {
    mocks.getExactTemplate.mockResolvedValue(record({
      bucket: 'other',
      scope: 'bucket',
    }));
    await expect(loadExactTreeTemplate({
      pin: pin(),
      bucket: 'acme',
      selection: 'new-instance',
    })).rejects.toBeInstanceOf(TreeTemplateUnavailable);
  });
});
