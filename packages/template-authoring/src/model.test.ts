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

/** Minimal schema-3 tree: a root, two required children, one optional child. */
function treeManifest() {
  return {
    schema: 3,
    kind: 'tree',
    id: 'acme/tree',
    version: '1.0.0',
    defaultLocale: 'en',
    label: {en: 'Policy tree'},
    acl: {
      owner: {label: {en: 'Owner'}, capabilities: ['read', 'edit']},
    },
    authoring: {presence: 'optional'},
    sectionTypes: {
      document: {label: {en: 'Section'}},
    },
    tree: {
      root: {
        key: 'root',
        type: 'document',
        label: {en: 'Policy tree'},
        authoring: {presence: 'required'},
        children: [
          {
            key: 'summary',
            type: 'document',
            label: {en: 'Summary'},
            authoring: {presence: 'required'},
            children: [],
          },
          {
            key: 'controls',
            type: 'document',
            label: {en: 'Controls'},
            authoring: {presence: 'required'},
            children: [],
          },
          {
            key: 'notes',
            type: 'document',
            label: {en: 'Notes'},
            authoring: {presence: 'optional', initial: 'included'},
            children: [],
          },
        ],
      },
    },
  };
}

/** Minimal schema-2 document: two sections, two blocks, one check. */
function documentManifest() {
  return {
    schema: 2,
    id: 'acme/policy',
    version: '2.0.0',
    defaultLocale: 'en',
    label: {en: 'Policy'},
    sections: [
      {key: 'body', label: {en: 'Body'}},
      {key: 'annex', label: {en: 'Annex'}},
    ],
    blocks: [
      {key: 'title', type: 'heading', label: {en: 'Title'}, required: true},
      {key: 'notes', type: 'paragraph', label: {en: 'Notes'}, required: false},
    ],
    checks: [{id: 'c1', kind: 'block_present', block: 'title'}],
  };
}

describe('summarizeManifest', () => {
  it('summarizes a schema-3 tree with root-first placements and child counts', () => {
    expect(summarizeManifest(treeManifest())).toEqual({
      schema: 3,
      kind: 'tree',
      id: 'acme/tree',
      version: '1.0.0',
      label: 'Policy tree',
      defaultLocale: 'en',
      sections: [],
      blocks: [],
      checks: 0,
      sectionTypes: [{key: 'document', label: 'Section'}],
      roles: [{key: 'owner', label: 'Owner', capabilities: ['read', 'edit']}],
      placements: [
        {key: 'root', label: 'Policy tree', type: 'document', depth: 0, required: true},
        {key: 'summary', label: 'Summary', type: 'document', depth: 1, required: true},
        {key: 'controls', label: 'Controls', type: 'document', depth: 1, required: true},
        {key: 'notes', label: 'Notes', type: 'document', depth: 1, required: false},
      ],
      requiredCount: 2,
      optionalCount: 1,
    });
  });

  it('summarizes a schema-2 document with sections, block counts, and checks', () => {
    expect(summarizeManifest(documentManifest())).toEqual({
      schema: 2,
      kind: 'document',
      id: 'acme/policy',
      version: '2.0.0',
      label: 'Policy',
      defaultLocale: 'en',
      sections: [
        {key: 'body', label: 'Body'},
        {key: 'annex', label: 'Annex'},
      ],
      blocks: [
        {key: 'title', label: 'Title', type: 'heading', required: true},
        {key: 'notes', label: 'Notes', type: 'paragraph', required: false},
      ],
      checks: 1,
      sectionTypes: [],
      roles: [],
      placements: [],
      requiredCount: 1,
      optionalCount: 1,
    });
  });

  it('inherits placement presence from the section type or manifest baseline', () => {
    const summary = summarizeManifest({
      schema: 3,
      kind: 'tree',
      id: 'acme/chain',
      version: '1.0.0',
      defaultLocale: 'en',
      label: 'Chain',
      authoring: {presence: 'optional'},
      sectionTypes: {
        document: {label: {en: 'Section'}, authoring: {presence: 'required'}},
        note: {label: {en: 'Note'}},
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
      sections: [],
      blocks: [],
      checks: 0,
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
