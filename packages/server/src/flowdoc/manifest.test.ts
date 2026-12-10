import {describe, expect, it} from 'vitest';
import type {SerializedEditorState} from 'lexical';

import {FlowdocError, type FlowdocErrorCode} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {buildManifest, parseManifest} from './manifest.js';
import {
  makeAsset,
  makeManifest,
  makeManifestBytes,
  makeSource,
} from './manifest.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

// The brief's fixture with `version` added to the text node so the literal
// matches Lexical's serialized shape (serialized text nodes always carry
// `version`). Cast through `unknown` because Lexical types nested children
// as the base `SerializedLexicalNode`, which lacks the element-node fields.
const document = {
  root: {
    type: 'root', version: 1, format: '', indent: 0, direction: null,
    children: [{
      type: 'paragraph', version: 1, format: '', indent: 0, direction: null,
      textFormat: 0, textStyle: '', '$': {blockId: 'b1'},
      children: [{type: 'text', version: 1, text: 'Hi', format: 0, style: '', mode: 'normal', detail: 0}],
    }],
  },
} as unknown as SerializedEditorState;

function expectCode(fn: () => unknown, code: FlowdocErrorCode): void {
  let caught: unknown;
  let threw = false;
  try {
    fn();
  } catch (error) {
    threw = true;
    caught = error;
  }
  expect(threw).toBe(true);
  expect(caught).toBeInstanceOf(FlowdocError);
  expect((caught as FlowdocError).code).toBe(code);
}

function omit(value: object, key: string): Record<string, unknown> {
  const rest: Record<string, unknown> = {...value};
  delete rest[key];
  return rest;
}

describe('buildManifest', () => {
  it('derives nodeTypes, features, comments, and history', () => {
    const manifest = buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 2, historyVersions: 1,
      historyIncluded: true, checksums: {}, warnings: [],
    });
    expect(manifest.nodeTypes).toContainEqual({type: 'paragraph', version: 1});
    expect(manifest.features).toMatchObject({comments: true, history: true, blockIds: true});
    expect(manifest.requiredFeatures).toContain('comments');
    expect(manifest.comments).toEqual({included: true, file: 'comments.json', count: 2});
    expect(manifest.history).toEqual({included: true, file: 'history.json', versions: 1});
  });

  it('emits history without a truncated flag', () => {
    const manifest = buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 3,
      historyIncluded: true, checksums: {},
      warnings: ['history truncated to the latest 3 versions'],
    });
    expect(Object.hasOwn(manifest, 'historyTruncated')).toBe(false);
    expect(manifest.history).toEqual({included: true, file: 'history.json', versions: 3});
    expect(manifest.warnings).toEqual(['history truncated to the latest 3 versions']);
  });

  it('rejects a content profile with comments or history', () => {
    expect(() => buildManifest({
      profile: 'content', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 1, historyVersions: 0,
      historyIncluded: false, checksums: {}, warnings: [],
    })).toThrow(FlowdocError);
    expect(() => buildManifest({
      profile: 'content', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 1,
      historyIncluded: true, checksums: {}, warnings: [],
    })).toThrow(FlowdocError);
  });

  it('rejects history counts that contradict historyIncluded', () => {
    expect(() => buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 2,
      historyIncluded: false, checksums: {}, warnings: [],
    })).toThrow(FlowdocError);
    expect(() => buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: -1, historyVersions: 0,
      historyIncluded: false, checksums: {}, warnings: [],
    })).toThrow(FlowdocError);
  });

  it('builds a content manifest without comments or history', () => {
    const manifest = buildManifest({
      profile: 'content', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 0,
      historyIncluded: false, checksums: {}, warnings: [],
    });
    expect(manifest.comments).toEqual({included: false, file: null, count: 0});
    expect(manifest.history).toEqual({included: false, file: null, versions: 0});
    expect(manifest.features.comments).toBe(false);
    expect(manifest.features.history).toBe(false);
    expect(manifest.requiredFeatures).not.toContain('comments');
    expect(manifest.requiredFeatures).toEqual(['blockIds']);
  });

  it('derives requiredFeatures from every true feature', () => {
    const manifest = buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [makeAsset()], commentsCount: 0, historyVersions: 0,
      historyIncluded: false, checksums: {}, warnings: [],
    });
    expect(manifest.features).toMatchObject({
      images: true, hostAnchors: false, blockIds: true,
      comments: true, history: false, sealedBlocks: false,
    });
    expect(manifest.requiredFeatures).toEqual(['images', 'blockIds', 'comments']);
  });

  it('detects host anchors while walking the document', () => {
    const withAnchor = {
      root: {
        type: 'root', version: 1, format: '', indent: 0, direction: null,
        children: [{
          type: 'paragraph', version: 1, format: '', indent: 0, direction: null,
          textFormat: 0, textStyle: '',
          children: [{
            type: 'host-anchor', version: 1, anchorType: 'contract',
            ref: 'crm:contract:8842', label: 'MSA 2026', display: 'inline',
          }],
        }],
      },
    } as unknown as SerializedEditorState;
    const manifest = buildManifest({
      profile: 'content', source: makeSource(), lexicalVersion: '0.54.0',
      document: withAnchor, assets: [], commentsCount: 0, historyVersions: 0,
      historyIncluded: false, checksums: {}, warnings: [],
    });
    expect(manifest.features.hostAnchors).toBe(true);
    expect(manifest.requiredFeatures).toContain('hostAnchors');
    expect(manifest.nodeTypes).toContainEqual({type: 'host-anchor', version: 1});
  });

  it('keeps the maximum version per node type', () => {
    const mixed = {
      root: {
        type: 'root', version: 1, format: '', indent: 0, direction: null,
        children: [
          {
            type: 'paragraph', version: 1, format: '', indent: 0,
            direction: null, children: [],
          },
          {
            type: 'paragraph', version: 3, format: '', indent: 0,
            direction: null, children: [],
          },
        ],
      },
    } as unknown as SerializedEditorState;
    const manifest = buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document: mixed, assets: [], commentsCount: 0, historyVersions: 0,
      historyIncluded: false, checksums: {}, warnings: [],
    });
    expect(manifest.nodeTypes).toContainEqual({type: 'paragraph', version: 3});
    expect(manifest.nodeTypes).not.toContainEqual({type: 'paragraph', version: 1});
  });

  it('passes checksums through and validates build inputs', () => {
    const checksums = {
      'document.json': `sha256:${'a'.repeat(64)}`,
      'comments.json': `sha256:${'b'.repeat(64)}`,
    };
    expect(() => buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 0,
      historyIncluded: false, checksums, warnings: [],
    })).not.toThrow();
    expect(() => buildManifest({
      profile: 'archive', source: makeSource({title: `x`.repeat(201)}),
      lexicalVersion: '0.54.0', document, assets: [], commentsCount: 0,
      historyVersions: 0, historyIncluded: false, checksums, warnings: [],
    })).toThrow(FlowdocError);
    expect(() => buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 0,
      historyIncluded: false, checksums, warnings: ['x'.repeat(501)],
    })).toThrow(FlowdocError);
    expect(() => buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [], commentsCount: 0, historyVersions: 0,
      historyIncluded: false,
      checksums: {'document.json': 'sha256:zz'}, warnings: [],
    })).toThrow(FlowdocError);
  });
});

describe('parseManifest', () => {
  it('accepts a valid manifest', () => {
    const parsed = parseManifest(makeManifestBytes(), limits);
    expect(parsed).toEqual(makeManifest());
  });

  it('rejects wrong format, version, profile, checksum, and extra files', () => {
    expect(() => parseManifest(Buffer.from('{}'), limits)).toThrow(/manifest/i);
    expect(() => parseManifest(
      makeManifestBytes({format: 'snofloc'}), limits,
    )).toThrow(/manifest/i);
    expect(() => parseManifest(
      makeManifestBytes({formatVersion: 2}), limits,
    )).toThrow(/version/i);
    expectCode(
      () => parseManifest(makeManifestBytes({formatVersion: 2}), limits),
      'UnsupportedFormatVersion',
    );
    expect(() => parseManifest(makeManifestBytes({profile: 'merge'}), limits)).toThrow(/profile/i);
    expect(() => parseManifest(
      makeManifestBytes({checksums: {'document.json': 'sha256:zz'}}), limits,
    )).toThrow(/checksum/i);
    expect(() => parseManifest(
      makeManifestBytes({checksumAlgorithm: 'md5'}), limits,
    )).toThrow(/manifest/i);
    expect(() => parseManifest(makeManifestBytes({extra: true}), limits)).toThrow(/manifest/i);
  });

  it('rejects unknown required features but allows unknown optional ones', () => {
    expect(() => parseManifest(
      makeManifestBytes({requiredFeatures: ['sealedBlocks']}), limits,
    )).toThrow(/feature/i);
    expectCode(
      () => parseManifest(
        makeManifestBytes({requiredFeatures: ['sealedBlocks']}), limits,
      ),
      'UnsupportedFeature',
    );
    expect(parseManifest(
      makeManifestBytes({features: {...makeManifest().features, futureThing: true}}),
      limits,
    ).warnings).toContain('unknown optional feature futureThing');
  });

  it('rejects inconsistent asset paths and duplicate ids', () => {
    expect(() => parseManifest(makeManifestBytes({
      assets: [{...makeManifest().assets[0], path: 'assets/other.png'}],
    }), limits)).toThrow(/asset path/i);
    expect(() => parseManifest(makeManifestBytes({
      assets: [makeManifest().assets[0], makeManifest().assets[0]],
    }), limits)).toThrow(/duplicate/i);
  });

  it('rejects a bare top-level historyTruncated key as an unknown key', () => {
    expect(() => parseManifest(
      makeManifestBytes({historyTruncated: true}), limits,
    )).toThrow(/manifest/i);
    expectCode(
      () => parseManifest(makeManifestBytes({historyTruncated: true}), limits),
      'InvalidManifest',
    );
  });

  it('rejects each missing required key', () => {
    for (const key of Object.keys(makeManifest()).filter(
      (key) => key !== 'annotations', // optional for legacy v1 compatibility
    )) {
      const bytes = Buffer.from(
        JSON.stringify(omit(makeManifest(), key)),
        'utf8',
      );
      expect(() => parseManifest(bytes, limits)).toThrow(/manifest/i);
    }
  });

  it('rejects non-object and non-JSON manifests', () => {
    expect(() => parseManifest(Buffer.from('[]'), limits)).toThrow(/manifest/i);
    expect(() => parseManifest(Buffer.from('null'), limits)).toThrow(/manifest/i);
    expect(() => parseManifest(Buffer.from('nope'), limits)).toThrow(/manifest/i);
    expect(() => parseManifest(Buffer.from([0xff, 0xfe, 0xfd]), limits))
      .toThrow(/manifest/i);
  });

  it('rejects manifests over maxManifestBytes', () => {
    expect(() => parseManifest(
      makeManifestBytes({'x-pad': 'a'.repeat(280_000)}), limits,
    )).toThrow(/manifest/i);
    expectCode(
      () => parseManifest(
        makeManifestBytes({'x-pad': 'a'.repeat(280_000)}), limits,
      ),
      'PayloadTooLarge',
    );
  });

  it('allows x- extension keys and ignores them', () => {
    const parsed = parseManifest(
      makeManifestBytes({'x-custom': {anything: 'here'}}),
      limits,
    );
    expect(Object.hasOwn(parsed, 'x-custom')).toBe(false);
  });

  it('rejects control characters and over-length source values', () => {
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({title: `x`.repeat(201)})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({title: 'bad\u0007title'})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({bucket: `x`.repeat(64)})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({key: `x`.repeat(1025)})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({key: '../evil'})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({
        source: makeSource({exportedBy: {id: 'u', name: `x`.repeat(81)}}),
      }),
      limits,
    )).toThrow(FlowdocError);
  });

  it('rejects malformed source timestamps, ids, and revision fields', () => {
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({createdAt: 'yesterday'})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({documentId: 'nope'})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({source: makeSource({revision: -1})}), limits,
    )).toThrow(FlowdocError);
    expect(() => parseManifest(
      makeManifestBytes({
        source: {...makeSource(), revisionSource: 'memory'},
      }),
      limits,
    )).toThrow(FlowdocError);
  });

  it('rejects control characters and over-length warnings', () => {
    expect(() => parseManifest(
      makeManifestBytes({warnings: ['x'.repeat(501)]}), limits,
    )).toThrow(/warning/i);
    expect(() => parseManifest(
      makeManifestBytes({warnings: ['bad\u0001warning']}), limits,
    )).toThrow(/warning/i);
    expect(() => parseManifest(
      makeManifestBytes({warnings: 'none'}), limits,
    )).toThrow(/manifest/i);
  });

  it('rejects non-array nodeTypes, assets, and requiredFeatures', () => {
    expect(() => parseManifest(
      makeManifestBytes({nodeTypes: 'root'}), limits,
    )).toThrow(/manifest/i);
    expect(() => parseManifest(
      makeManifestBytes({assets: {}}), limits,
    )).toThrow(/manifest/i);
    expect(() => parseManifest(
      makeManifestBytes({requiredFeatures: 'comments'}), limits,
    )).toThrow(/manifest/i);
  });

  it('rejects malformed asset entries', () => {
    expect(() => parseManifest(
      makeManifestBytes({assets: [{...makeAsset(), id: 'not-a-uuid'}]}), limits,
    )).toThrow(/asset/i);
    expect(() => parseManifest(
      makeManifestBytes({assets: [{...makeAsset(), mimeType: 'image/svg+xml'}]}),
      limits,
    )).toThrow(/asset/i);
    expect(() => parseManifest(
      makeManifestBytes({assets: [{...makeAsset(), sha256: 'ZZ'}]}), limits,
    )).toThrow(/asset/i);
    expect(() => parseManifest(
      makeManifestBytes({assets: [{...makeAsset(), byteSize: 0}]}), limits,
    )).toThrow(/asset/i);
    expect(() => parseManifest(
      makeManifestBytes({assets: [{...makeAsset(), width: 0}]}), limits,
    )).toThrow(/asset/i);
  });

  it('rejects more assets than the limit allows', () => {
    const assets = Array.from({length: limits.maxAssets + 1}, (_, i) => {
      const id = `33333333-3333-4333-8333-${String(i + 1).padStart(12, '0')}`;
      return makeAsset({id, path: `assets/${id}.png`});
    });
    expect(() => parseManifest(makeManifestBytes({assets}), limits))
      .toThrow(/assets/i);
  });

  it('rejects checksum keys that are not safe relative paths', () => {
    const checksum = `sha256:${'a'.repeat(64)}`;
    for (const key of [
      '../document.json',
      '/etc/passwd',
      'a//b',
      'a/../b',
      'C:\\evil',
      'a\\b',
      'a\0b',
    ]) {
      expect(() => parseManifest(
        makeManifestBytes({checksums: {[key]: checksum}}), limits,
      )).toThrow(/checksum/i);
    }
    expect(() => parseManifest(
      makeManifestBytes({checksums: {'manifest.json': checksum}}), limits,
    )).toThrow(/checksum/i);
  });

  it('rejects profile, feature, and comment/history inconsistencies', () => {
    expect(() => parseManifest(makeManifestBytes({
      profile: 'content',
      comments: {included: true, file: 'comments.json', count: 1},
    }), limits)).toThrow(/manifest/i);
    expect(() => parseManifest(makeManifestBytes({
      profile: 'content',
      features: {...makeManifest().features, comments: false, history: true},
      comments: {included: false, file: null, count: 0},
      history: {included: true, file: 'history.json', versions: 1},
    }), limits)).toThrow(/manifest/i);
    expect(() => parseManifest(makeManifestBytes({
      features: {...makeManifest().features, comments: false},
      comments: {included: false, file: null, count: 0},
      requiredFeatures: ['images', 'blockIds', 'comments'],
    }), limits)).toThrow(/feature/i);
    expect(() => parseManifest(makeManifestBytes({
      history: {included: false, file: null, versions: 2},
    }), limits)).toThrow(/manifest/i);
  });

  it('round-trips a manifest built by buildManifest', () => {
    const asset = makeAsset();
    const built = buildManifest({
      profile: 'archive', source: makeSource(), lexicalVersion: '0.54.0',
      document, assets: [asset], commentsCount: 2, historyVersions: 1,
      historyIncluded: true,
      checksums: {
        'document.json': `sha256:${'a'.repeat(64)}`,
        'comments.json': `sha256:${'b'.repeat(64)}`,
        'history.json': `sha256:${'c'.repeat(64)}`,
        [asset.path]: `sha256:${'d'.repeat(64)}`,
      },
      warnings: ['one warning'],
    });
    const parsed = parseManifest(
      Buffer.from(JSON.stringify(built), 'utf8'),
      limits,
    );
    expect(parsed).toEqual(built);
    expect(Object.hasOwn(parsed, 'historyTruncated')).toBe(false);
  });
});
