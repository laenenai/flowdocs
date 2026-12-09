import {describe, expect, it} from 'vitest';

import {TemplateAuthoringHttpError} from './errors.js';
import {
  authoringBody,
  describePublishError,
  formatValidationErrors,
  localizedText,
  summarizeManifest,
  validateBody,
} from './model.js';

/** Minimal schema-1 tree: two section types, blocks/checks, and placements. */
function treeManifest() {
  return {
    schema: 1,
    kind: 'tree',
    id: 'acme/tree',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Policy tree'},
    acl: {
      owner: {label: {en: 'Owner'}, capabilities: ['read', 'edit', 'manage_tree']},
      reviewer: {label: {en: 'Reviewer'}, capabilities: ['read', 'review']},
    },
    authoring: {presence: 'optional'},
    sectionTypes: {
      overview: {
        label: {en: 'Overview'},
        review: 'required',
        blocks: [
          {key: 'summary', type: 'paragraph', label: {en: 'Summary'}, required: true},
          {key: 'notes', type: 'paragraph', label: {en: 'Notes'}, required: false},
        ],
        checks: [
          {id: 'summary-filled', kind: 'block_filled', block: 'summary', message: 'Fill it', severity: 'blocking'},
        ],
      },
      details: {
        label: {en: 'Details'},
        review: 'optional',
        blocks: [{key: 'items', type: 'table', label: {en: 'Items'}, required: true}],
        checks: [
          {id: 'items-rows', kind: 'table_min_rows', block: 'items', message: 'One row', severity: 'advisory'},
        ],
      },
    },
    tree: {
      root: {
        key: 'root',
        type: 'overview',
        label: {en: 'Policy tree'},
        authoring: {presence: 'required'},
        children: [
          {
            key: 'summary',
            type: 'overview',
            label: {en: 'Summary'},
            authoring: {presence: 'required'},
            children: [],
          },
          {
            key: 'controls',
            type: 'overview',
            label: {en: 'Controls'},
            authoring: {presence: 'required'},
            children: [],
          },
          {
            key: 'notes',
            type: 'details',
            label: {en: 'Notes'},
            authoring: {presence: 'optional', initial: 'included'},
            children: [],
          },
        ],
      },
    },
  };
}

describe('summarizeManifest', () => {
  it('summarizes a schema-1 tree manifest with section blocks/checks', () => {
    expect(summarizeManifest(treeManifest())).toEqual({
      schema: 1,
      kind: 'tree',
      id: 'acme/tree',
      version: '1.0.0',
      label: 'Policy tree',
      defaultLocale: 'en',
      sectionTypes: [
        {
          key: 'overview',
          label: 'Overview',
          review: 'required',
          blocks: [
            {key: 'summary', label: 'Summary', type: 'paragraph', required: true},
            {key: 'notes', label: 'Notes', type: 'paragraph', required: false},
          ],
          checks: [
            {id: 'summary-filled', kind: 'block_filled', block: 'summary', severity: 'blocking'},
          ],
        },
        {
          key: 'details',
          label: 'Details',
          review: 'optional',
          blocks: [{key: 'items', label: 'Items', type: 'table', required: true}],
          checks: [
            {id: 'items-rows', kind: 'table_min_rows', block: 'items', severity: 'advisory'},
          ],
        },
      ],
      roles: [
        {key: 'owner', label: 'Owner', capabilities: ['read', 'edit', 'manage_tree']},
        {key: 'reviewer', label: 'Reviewer', capabilities: ['read', 'review']},
      ],
      placements: [
        {key: 'root', label: 'Policy tree', type: 'overview', depth: 0, required: true},
        {key: 'summary', label: 'Summary', type: 'overview', depth: 1, required: true},
        {key: 'controls', label: 'Controls', type: 'overview', depth: 1, required: true},
        {key: 'notes', label: 'Notes', type: 'details', depth: 1, required: false},
      ],
      requiredCount: 2,
      optionalCount: 1,
    });
  });

  it('treats schema 3 and document manifests as unknown', () => {
    expect(summarizeManifest({schema: 3, kind: 'tree'})).toMatchObject({
      schema: null,
      kind: 'unknown',
    });
    expect(summarizeManifest({schema: 2, id: 'acme/policy', blocks: []})).toMatchObject({
      schema: null,
      kind: 'unknown',
    });
    expect(summarizeManifest({schema: 1, blocks: []})).toMatchObject({
      schema: null,
      kind: 'unknown',
    });
  });

  it('inherits placement presence from the section type or manifest baseline', () => {
    const summary = summarizeManifest({
      schema: 1,
      kind: 'tree',
      id: 'acme/chain',
      version: '1.0.0',
      defaultLocale: 'en',
      label: 'Chain',
      authoring: {presence: 'optional'},
      sectionTypes: {
        document: {label: {en: 'Section'}, review: 'required', authoring: {presence: 'required'}},
        note: {label: {en: 'Note'}, review: 'optional'},
      },
      tree: {
        root: {
          key: 'root',
          type: 'document',
          label: 'Root',
          authoring: {presence: 'required'},
          children: [
            {key: 'inherited', type: 'document', label: 'Inherited'},
            {key: 'fallback', type: 'note', label: 'Fallback'},
          ],
        },
      },
    });
    expect(summary.placements).toEqual([
      {key: 'root', label: 'Root', type: 'document', depth: 0, required: true},
      {key: 'inherited', label: 'Inherited', type: 'document', depth: 1, required: true},
      {key: 'fallback', label: 'Fallback', type: 'note', depth: 1, required: false},
    ]);
    expect(summary.requiredCount).toBe(1);
    expect(summary.optionalCount).toBe(1);
  });

  it('degrades to an empty unknown summary for non-manifest input', () => {
    expect(summarizeManifest(null)).toEqual({
      schema: null,
      kind: 'unknown',
      id: '',
      version: '',
      label: '',
      defaultLocale: null,
      sectionTypes: [],
      roles: [],
      placements: [],
      requiredCount: 0,
      optionalCount: 0,
    });
  });
});

describe('localizedText', () => {
  it('prefers English, then any non-blank string, trimmed for display', () => {
    expect(localizedText('Plain')).toBe('Plain');
    expect(localizedText('  Policy  ')).toBe('Policy');
    expect(localizedText({en: 'Hello'})).toBe('Hello');
    expect(localizedText({ar: 'Arabic label'})).toBe('Arabic label');
    expect(localizedText({en: '   ', ar: 'Fallback'})).toBe('Fallback');
  });

  it('returns an empty string when no usable text exists', () => {
    expect(localizedText(null)).toBe('');
    expect(localizedText(undefined)).toBe('');
    expect(localizedText({})).toBe('');
    expect(localizedText({en: ''})).toBe('');
  });
});

describe('request bodies', () => {
  it('validateBody returns only source and format', () => {
    expect(validateBody({source: 'schema: 1', format: 'yaml'})).toEqual({
      source: 'schema: 1',
      format: 'yaml',
    });
  });

  it('authoringBody omits the bucket for deployment scope', () => {
    const body = authoringBody({
      source: 'schema: 1',
      format: 'yaml',
      scope: 'deployment',
      bucket: 'acme',
    });
    expect(body).toEqual({source: 'schema: 1', format: 'yaml', scope: 'deployment'});
    expect(body).not.toHaveProperty('bucket');
  });

  it('authoringBody keeps the bucket for bucket scope', () => {
    expect(
      authoringBody({source: 'schema: 1', format: 'json', scope: 'bucket', bucket: 'acme'}),
    ).toEqual({source: 'schema: 1', format: 'json', scope: 'bucket', bucket: 'acme'});
    expect(authoringBody({source: 'x', format: 'json', scope: 'bucket'})).not.toHaveProperty(
      'bucket',
    );
  });
});

describe('formatValidationErrors', () => {
  it('returns an empty string for no errors', () => {
    expect(formatValidationErrors([])).toBe('');
  });

  it('qualifies a message with its path', () => {
    expect(formatValidationErrors([{path: '$.version', message: 'bad'}])).toBe('$.version: bad');
  });

  it('returns just the message for root-path errors', () => {
    expect(formatValidationErrors([{path: '$', message: 'manifest must be an object'}])).toBe(
      'manifest must be an object',
    );
  });

  it('joins multiple errors with newlines', () => {
    expect(
      formatValidationErrors([
        {path: '$.id', message: 'a'},
        {path: '$.blocks[0].key', message: 'b'},
      ]),
    ).toBe('$.id: a\n$.blocks[0].key: b');
  });
});

describe('TemplateAuthoringHttpError', () => {
  it('carries status, code, body, and filtered details.errors', () => {
    const body = {
      error: 'Template invalid',
      code: 'TemplateInvalid',
      details: {errors: [{path: '$.id', message: 'bad'}, {path: 3}]},
    };
    const error = new TemplateAuthoringHttpError(422, body);
    expect(error.status).toBe(422);
    expect(error.code).toBe('TemplateInvalid');
    expect(error.body).toBe(body);
    expect(error.errors).toEqual([{path: '$.id', message: 'bad'}]);
    expect(error.message).toBe('Template invalid');
    expect(error.name).toBe('TemplateAuthoringHttpError');
  });

  it('defaults code, errors, and message when the body is unusable', () => {
    const error = new TemplateAuthoringHttpError(0, undefined, 'fetch failed');
    expect(error.code).toBeNull();
    expect(error.errors).toEqual([]);
    expect(error.body).toBeUndefined();
    expect(error.message).toBe('fetch failed');

    const untyped = new TemplateAuthoringHttpError(502, 'gateway');
    expect(untyped.code).toBeNull();
    expect(untyped.errors).toEqual([]);
    expect(untyped.message).toBe('Template authoring request failed (HTTP 502)');
  });
});

describe('describePublishError', () => {
  it('explains expired sessions', () => {
    expect(describePublishError(new TemplateAuthoringHttpError(401, {error: 'unauthorized'}))).toBe(
      'Your session has expired. Sign in again, then retry the publish.',
    );
  });

  it('explains the publish permission rule', () => {
    expect(describePublishError(new TemplateAuthoringHttpError(403, {error: 'forbidden'}))).toBe(
      'Publishing templates requires the service token or a bucket-wide owner grant.',
    );
  });

  it('distinguishes the two 409 codes', () => {
    expect(
      describePublishError(
        new TemplateAuthoringHttpError(409, {error: 'exists', code: 'TemplateVersionExists'}),
      ),
    ).toBe(
      'This template version is already published with a different manifest. Publish a new version instead.',
    );
    expect(
      describePublishError(
        new TemplateAuthoringHttpError(409, {error: 'conflict', code: 'TemplateVersionConflict'}),
      ),
    ).toBe(
      'This template id and version already exist in another scope, bucket, or state. Choose a new id or version.',
    );
  });

  it('formats attached validation errors', () => {
    const error = new TemplateAuthoringHttpError(422, {
      error: 'Template invalid',
      code: 'TemplateInvalid',
      details: {errors: [{path: '$.id', message: 'bad'}]},
    });
    expect(describePublishError(error)).toBe('The template source is invalid:\n$.id: bad');
  });

  it('falls back to the error message', () => {
    expect(describePublishError(new Error('network down'))).toBe('network down');
    expect(describePublishError(undefined)).toBe(
      'Publishing failed. Check your connection and try again.',
    );
  });
});
