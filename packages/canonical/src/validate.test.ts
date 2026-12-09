import {describe, expect, it} from 'vitest';

import {CanonicalValidationError, validateCanonicalDocument} from './validate.js';
import type {CanonicalDocument} from './types.js';

const valid: CanonicalDocument = {
  schemaVersion: 1,
  blocks: [
    {
      id: 'blk_a',
      type: 'paragraph',
      attrs: {},
      content: [{type: 'text', text: 'Hello'}],
    },
  ],
};

function issuesOf(value: unknown): Array<{path: string; message: string}> {
  try {
    validateCanonicalDocument(value);
  } catch (error) {
    expect(error).toBeInstanceOf(CanonicalValidationError);
    return (error as CanonicalValidationError).issues;
  }
  throw new Error('Expected validation to fail');
}

describe('validateCanonicalDocument', () => {
  it('accepts a minimal document', () => {
    expect(validateCanonicalDocument(valid)).toEqual(valid);
  });

  it('rejects a block without an id', () => {
    const issues = issuesOf({
      schemaVersion: 1,
      blocks: [{type: 'paragraph', attrs: {}}],
    });
    expect(issues).toContainEqual(
      expect.objectContaining({path: '$.blocks[0].id'}),
    );
  });

  it('rejects duplicate ids and points at the second occurrence', () => {
    const issues = issuesOf({
      schemaVersion: 1,
      blocks: [
        {id: 'dup', type: 'paragraph', attrs: {}},
        {id: 'dup', type: 'paragraph', attrs: {}},
      ],
    });
    expect(issues).toContainEqual(
      expect.objectContaining({path: '$.blocks[1].id'}),
    );
  });

  it('accepts an unknown block type and preserves its meta', () => {
    const document = {
      schemaVersion: 1,
      blocks: [
        {
          id: 'blk_x',
          type: 'future-widget',
          attrs: {size: 2},
          meta: {lexical: {type: 'future-widget', version: 1}},
        },
      ],
    };
    expect(validateCanonicalDocument(document)).toEqual(document);
  });

  it('accepts an unknown inline node through the unknown escape hatch', () => {
    const document = {
      schemaVersion: 1,
      blocks: [
        {
          id: 'blk_x',
          type: 'paragraph',
          attrs: {},
          content: [
            {
              type: 'unknown',
              nodeType: 'future-inline',
              meta: {lexical: {type: 'future-inline', version: 1}},
            },
          ],
        },
      ],
    };
    expect(validateCanonicalDocument(document)).toEqual(document);
  });

  it('requires a hash when an image is present and allows null when missing', () => {
    const base = {
      schemaVersion: 1,
      blocks: [
        {
          id: 'blk_img',
          type: 'paragraph',
          attrs: {},
          content: [
            {
              type: 'image',
              assetId: 'asset-1',
              alt: 'diagram',
              width: 640,
              height: 480,
            },
          ],
        },
      ],
    };
    expect(issuesOf(base).some((issue) => issue.path.endsWith('.sha256'))).toBe(
      true,
    );
    expect(
      validateCanonicalDocument({
        ...base,
        blocks: [
          {
            ...base.blocks[0],
            content: [
              {
                ...base.blocks[0]!.content![0],
                sha256: null,
                assetStatus: 'missing',
              },
            ],
          },
        ],
      }),
    ).toBeDefined();
  });

  it('rejects an unknown schema version', () => {
    expect(issuesOf({schemaVersion: 2, blocks: []})).toContainEqual(
      expect.objectContaining({path: '$.schemaVersion'}),
    );
  });
});
