import type {Request} from 'express';
import {describe, expect, it} from 'vitest';
import {
  TEMPLATE_SOURCE_MAX_BYTES,
  canPublishTemplates,
  parseTemplateSource,
  readPublishRequest,
  readSourceRequest,
  templateSourceError,
} from './authoring-http.js';
import {TemplateValidationError} from './types.js';

const req = (body: unknown) => ({body}) as Request;

const scope = (overrides = {}) => ({
  actor: {id: 'u1', name: 'Ada', color: '#2563eb'},
  bucket: 'acme',
  prefix: '',
  role: 'owner' as const,
  admin: false,
  service: false,
  wildcard: false,
  ...overrides,
});

function jsonManifest() {
  return {
    schema: 1,
    kind: 'tree',
    id: 'test-tree',
    version: '1.0.0',
    defaultLocale: 'en',
    label: 'Test tree',
    acl: {
      owner: {
        label: 'Owner',
        capabilities: ['read', 'comment', 'edit', 'review', 'manage_tree'],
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
      document: {
        label: 'Document',
        content: {kind: 'document'},
        blocks: [],
        checks: [],
        review: 'none',
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'document',
        label: 'Tree',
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
  };
}

describe('readSourceRequest', () => {
  it('accepts yaml and json with a source', () => {
    expect(readSourceRequest(req({source: 'schema: 1', format: 'yaml'}))).toEqual({
      source: 'schema: 1',
      format: 'yaml',
    });
  });

  it('rejects a missing source, a non-string source, and an unknown format', () => {
    expect(() => readSourceRequest(req({format: 'yaml'}))).toThrow(/source is required/i);
    expect(() => readSourceRequest(req({source: 1, format: 'yaml'}))).toThrow(/source is required/i);
    expect(() => readSourceRequest(req({source: 'x', format: 'toml'}))).toThrow(/format/i);
  });

  it('rejects a source over the byte limit before parsing', () => {
    const source = 'x'.repeat(TEMPLATE_SOURCE_MAX_BYTES + 1);
    expect(() => readSourceRequest(req({source, format: 'yaml'}))).toThrow(/256 KiB/);
  });
});

describe('parseTemplateSource', () => {
  it('normalizes a JSON tree manifest', () => {
    const manifest = parseTemplateSource(JSON.stringify(jsonManifest()), 'json');
    expect(manifest.schema).toBe(1);
    expect(manifest.kind).toBe('tree');
    expect(manifest.id).toBe('test-tree');
  });

  it('returns a path for a YAML parse error', () => {
    expect(() => parseTemplateSource('blocks: [', 'yaml')).toThrow(TemplateValidationError);
  });
});

describe('templateSourceError', () => {
  it('returns the path and strips the leading path prefix from the message', () => {
    const error = new TemplateValidationError('$.schema', 'schema must be 1, 2, or 3');
    expect(templateSourceError(error)).toEqual({
      path: '$.schema',
      message: 'schema must be 1, 2, or 3',
    });
  });

  it('returns null for an unrelated error', () => {
    expect(templateSourceError(new Error('boom'))).toBeNull();
  });
});

describe('readPublishRequest', () => {
  it('requires a bucket exactly for bucket scope', () => {
    expect(readPublishRequest(req({source: 'x', format: 'yaml', scope: 'deployment'}))).toEqual({
      source: 'x', format: 'yaml', scope: 'deployment', bucket: null,
    });
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'bucket'}))).toThrow(/bucket/i);
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'deployment', bucket: 'acme'}))).toThrow(/bucket/i);
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'other'}))).toThrow(/scope/i);
  });

  it('distinguishes a missing bucket from a malformed bucket name', () => {
    for (const bucket of [undefined, null, '']) {
      try {
        readPublishRequest(req({source: 'x', format: 'yaml', scope: 'bucket', bucket}));
        expect.unreachable('expected the missing bucket to be rejected');
      } catch (error) {
        expect(error).toMatchObject({
          status: 422,
          code: 'TemplateBucketRequired',
          message: 'bucket is required for bucket scope',
        });
      }
    }
    expect(() => readPublishRequest(req({source: 'x', format: 'yaml', scope: 'bucket', bucket: 'INVALID'})))
      .toThrow(expect.objectContaining({status: 400, code: 'InvalidBucketName'}));
  });
});

describe('canPublishTemplates', () => {
  it('allows admins for both scopes', () => {
    expect(canPublishTemplates(scope({admin: true}), {scope: 'deployment', bucket: null})).toBe(true);
    expect(canPublishTemplates(scope({admin: true}), {scope: 'bucket', bucket: 'acme'})).toBe(true);
  });

  it('allows a bucket-wide owner for its own bucket only', () => {
    expect(canPublishTemplates(scope(), {scope: 'bucket', bucket: 'acme'})).toBe(true);
    expect(canPublishTemplates(scope(), {scope: 'bucket', bucket: 'other'})).toBe(false);
    expect(canPublishTemplates(scope(), {scope: 'deployment', bucket: null})).toBe(false);
  });

  it('denies a prefix-scoped owner, a document owner, and non-owners', () => {
    expect(canPublishTemplates(scope({prefix: 'projects/'}), {scope: 'bucket', bucket: 'acme'})).toBe(false);
    expect(canPublishTemplates(scope({documentId: 'doc-1'}), {scope: 'bucket', bucket: 'acme'})).toBe(false);
    expect(canPublishTemplates(scope({role: 'editor'}), {scope: 'bucket', bucket: 'acme'})).toBe(false);
  });
});
