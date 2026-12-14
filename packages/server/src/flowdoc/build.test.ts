import {describe, expect, it} from 'vitest';
import {buildFlowdoc} from './build.js';
import {readFlowdocLimits} from './limits.js';
import {readFlowdocZip, openFlowdocZip} from './zip.js';
import {
  makeBuildInput,
  makeAssetEntry,
  makeBuildDocument,
  PNG_BYTES,
  sha256Hex,
  BUILD_ASSET_ID,
} from './build.test-helpers.js';
import {FlowdocError, type FlowdocErrorCode} from './errors.js';
import {makeHistory, makeVersion, makeVersionDocument} from './history.test-helpers.js';
import {parseManifest} from './manifest.js';
import type {SerializedEditorState} from 'lexical';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

const ASSET_PATH = `assets/${BUILD_ASSET_ID}.png`;

async function expectBuildCode(
  input: Parameters<typeof buildFlowdoc>[0],
  code: FlowdocErrorCode,
): Promise<void> {
  let caught: unknown;
  try {
    await buildFlowdoc(input);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(FlowdocError);
  expect((caught as FlowdocError).code).toBe(code);
}

it('builds a content archive without comments, history, or markIds', async () => {
  const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
  expect(manifest.comments.included).toBe(false);
  expect(manifest.history.included).toBe(false);
  const files = await readFlowdocZip(bytes, limits);
  expect(files.has('comments.json')).toBe(false);
  expect(files.has('history.json')).toBe(false);
  expect(files.get('document.json')!.toString()).not.toContain('markIds');
});

it('builds an archive with comments and history and checksums every file', async () => {
  const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true}));
  expect(manifest.comments.included).toBe(true);
  expect(manifest.history.included).toBe(true);
  const files = await readFlowdocZip(bytes, limits);
  expect(files.has('comments.json')).toBe(true);
  expect(files.has('history.json')).toBe(true);
  expect(files.has(ASSET_PATH)).toBe(true);
  for (const [path, checksum] of Object.entries(manifest.checksums)) {
    expect(checksum, path).toMatch(/^sha256:[0-9a-f]{64}$/);
  }
});

it('fails when a referenced document asset is missing', async () => {
  await expect(buildFlowdoc(makeBuildInput({profile: 'content', assets: []}))).rejects.toThrow(/asset/i);
});

it('fails when a comment image anchor has no asset', async () => {
  await expect(buildFlowdoc(makeBuildInput({profile: 'archive', assets: [], commentsWithImageAnchor: true}))).rejects.toThrow(/asset/i);
});

it('writes stable entry order and a SHA-256 for every non-manifest file', async () => {
  const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  expect(Object.keys(manifest.checksums).sort()).toEqual([
    'annotations.json',
    ASSET_PATH,
    'comments.json',
    'document.json',
  ]);
  expect(bytes.subarray(0, 2)).toEqual(Buffer.from('PK'));
  // The builder sorted before writing: central-directory order is deterministic.
  const files = await readFlowdocZip(bytes, limits);
  expect(files.has('manifest.json')).toBe(true);
});

describe('determinism and entry order (addendum)', () => {
  it('produces byte-identical archives for identical input without mutating it', async () => {
    const input = makeBuildInput({profile: 'archive', includeHistory: true});
    const documentBefore = JSON.stringify(input.document);
    const commentsBefore = JSON.stringify(input.comments);
    const first = await buildFlowdoc(input);
    const second = await buildFlowdoc({
      ...input,
      document: structuredClone(input.document),
      comments: structuredClone(input.comments),
      history: structuredClone(input.history),
      warnings: [...input.warnings],
      assets: input.assets.map((asset) => ({entry: {...asset.entry}, bytes: asset.bytes})),
    });
    expect(Buffer.compare(first.bytes, second.bytes)).toBe(0);
    expect(second.manifest).toEqual(first.manifest);
    expect(JSON.stringify(input.document)).toBe(documentBefore);
    expect(JSON.stringify(input.comments)).toBe(commentsBefore);
  });

  it('writes manifest.json first, then the remaining paths byte-wise sorted', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true}));
    const zip = await openFlowdocZip(bytes, limits);
    try {
      expect(zip.paths).toEqual([
        'manifest.json',
        'annotations.json',
        ASSET_PATH,
        'comments.json',
        'document.json',
        'history.json',
      ]);
    } finally {
      await zip.close();
    }
  });

  it('writes the referenced asset after the manifest for the content profile', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
    const zip = await openFlowdocZip(bytes, limits);
    try {
      expect(zip.paths).toEqual(['manifest.json', ASSET_PATH, 'document.json']);
    } finally {
      await zip.close();
    }
  });

  it('sorts manifest assets by id even when the input is unsorted', async () => {
    const {manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive', assets: 2}));
    expect(manifest.assets.map((asset) => asset.id)).toEqual([
      '23333333-3333-4333-8333-333333333333',
      BUILD_ASSET_ID,
    ]);
  });
});

describe('profiles (addendum)', () => {
  it('content drops provided assets the document does not reference', async () => {
    const {bytes, manifest} = await buildFlowdoc(
      makeBuildInput({profile: 'content', document: makeBuildDocument()}),
    );
    const files = await readFlowdocZip(bytes, limits);
    expect(files.has(ASSET_PATH)).toBe(false);
    expect(manifest.assets).toEqual([]);
    expect(manifest.features.images).toBe(false);
  });

  it('content ignores supplied comments and history instead of failing', async () => {
    const {bytes, manifest} = await buildFlowdoc(
      makeBuildInput({
        profile: 'content',
        includeHistory: true,
        commentsWithImageAnchor: true,
      }),
    );
    const files = await readFlowdocZip(bytes, limits);
    expect(files.has('comments.json')).toBe(false);
    expect(files.has('history.json')).toBe(false);
    expect(manifest.comments).toEqual({included: false, file: null, count: 0});
    expect(manifest.history).toEqual({included: false, file: null, versions: 0});
  });

  it('archive with no comments file writes an empty comments.json', async () => {
    const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive', comments: null}));
    const files = await readFlowdocZip(bytes, limits);
    expect(files.has('comments.json')).toBe(true);
    expect(JSON.parse(files.get('comments.json')!.toString())).toEqual({threads: []});
    expect(manifest.comments).toEqual({included: true, file: 'comments.json', count: 0});
    // The document mark has no thread to belong to: an orphan-mark warning.
    expect(manifest.warnings).toEqual(['orphan comment mark c-1']);
  });

  it('archive without history is valid', async () => {
    const {bytes, manifest} = await buildFlowdoc(makeBuildInput({profile: 'archive', history: null}));
    const files = await readFlowdocZip(bytes, limits);
    expect(files.has('history.json')).toBe(false);
    expect(manifest.history).toEqual({included: false, file: null, versions: 0});
  });
});

describe('warnings (addendum)', () => {
  it('keeps input warnings first, appends orphan-mark warnings, and enforces maxWarnings', async () => {
    const built = await buildFlowdoc(
      makeBuildInput({
        profile: 'archive',
        warnings: ['first', 'second'],
        markIds: ['c-1', 'orphan-1'],
      }),
    );
    expect(built.manifest.warnings).toEqual([
      'first',
      'second',
      'orphan comment mark orphan-1',
    ]);
    await expect(
      buildFlowdoc(
        makeBuildInput({
          profile: 'archive',
          warnings: ['first', 'second'],
          markIds: ['c-1', 'orphan-1'],
          limits: {...limits, maxWarnings: 2},
        }),
      ),
    ).rejects.toThrow(/warning/i);
  });
});

describe('asset integrity (addendum)', () => {
  it('rejects a sha256 that does not match the provided bytes', async () => {
    await expectBuildCode(
      makeBuildInput({
        profile: 'archive',
        assets: [{entry: makeAssetEntry({sha256: '0'.repeat(64)}), bytes: PNG_BYTES}],
      }),
      'AssetIntegrityError',
    );
  });

  it('rejects a byteSize that does not match the provided bytes', async () => {
    await expectBuildCode(
      makeBuildInput({
        profile: 'archive',
        assets: [{entry: makeAssetEntry({byteSize: PNG_BYTES.length + 1}), bytes: PNG_BYTES}],
      }),
      'AssetIntegrityError',
    );
  });

  it('rejects duplicate asset ids and duplicate paths', async () => {
    await expect(
      buildFlowdoc(
        makeBuildInput({
          profile: 'archive',
          assets: [
            {entry: makeAssetEntry(), bytes: PNG_BYTES},
            {entry: makeAssetEntry(), bytes: PNG_BYTES},
          ],
        }),
      ),
    ).rejects.toThrow(/duplicate asset id/i);
    await expect(
      buildFlowdoc(
        makeBuildInput({
          profile: 'archive',
          assets: [
            {entry: makeAssetEntry(), bytes: PNG_BYTES},
            {
              entry: makeAssetEntry({
                id: '44444444-4444-4444-8444-444444444444',
                path: ASSET_PATH,
              }),
              bytes: PNG_BYTES,
            },
          ],
        }),
      ),
    ).rejects.toThrow(/duplicate asset path/i);
  });

  it('reserves the JSON file names and rejects unsafe asset paths', async () => {
    for (const path of ['manifest.json', 'document.json', 'comments.json', 'history.json']) {
      await expectBuildCode(
        makeBuildInput({
          profile: 'archive',
          assets: [{entry: makeAssetEntry({path}), bytes: PNG_BYTES}],
        }),
        'AssetIntegrityError',
      );
    }
    await expectBuildCode(
      makeBuildInput({
        profile: 'archive',
        assets: [
          {entry: makeAssetEntry({path: 'assets/../beyond.png'}), bytes: PNG_BYTES},
        ],
      }),
      'AssetIntegrityError',
    );
  });

  it('enforces the maxAssets limit on the written asset set', async () => {
    await expectBuildCode(
      makeBuildInput({profile: 'archive', limits: {...limits, maxAssets: 0}}),
      'PayloadTooLarge',
    );
  });
});

describe('history (addendum)', () => {
  it('validates version documents in export mode: invalid CSS fails the build', async () => {
    const document = makeVersionDocument({}) as unknown as {
      root: {children: Array<{children: Array<{style?: string}>}>};
    };
    document.root.children[0].children[0].style = 'position: fixed';
    const history = makeHistory({
      versions: [makeVersion(0, {document: document as unknown as SerializedEditorState})],
    });
    await expect(
      buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true, history})),
    ).rejects.toThrow(/css/i);
  });

  it('allows version documents to reference assets the archive does not carry', async () => {
    const missingAssetId = '99999999-9999-4999-8999-999999999999';
    const {bytes, manifest} = await buildFlowdoc(
      makeBuildInput({
        profile: 'archive',
        includeHistory: true,
        history: makeHistory({assetId: missingAssetId}),
      }),
    );
    expect(manifest.warnings).toEqual([]);
    const files = await readFlowdocZip(bytes, limits);
    expect(files.get('history.json')!.toString()).toContain(missingAssetId);
  });

  it('preserves historyTruncated and omits it when absent', async () => {
    const truncated = await buildFlowdoc(
      makeBuildInput({
        profile: 'archive',
        includeHistory: true,
        history: {...makeHistory(), historyTruncated: true},
      }),
    );
    const truncatedFiles = await readFlowdocZip(truncated.bytes, limits);
    expect(
      JSON.parse(truncatedFiles.get('history.json')!.toString()).historyTruncated,
    ).toBe(true);

    const plain = await buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true}));
    const plainFiles = await readFlowdocZip(plain.bytes, limits);
    expect(
      Object.hasOwn(JSON.parse(plainFiles.get('history.json')!.toString()), 'historyTruncated'),
    ).toBe(false);
  });

  it('enforces the maxHistoryVersions limit on the supplied history', async () => {
    const history = makeHistory({
      versions: [makeVersion(0), makeVersion(1), makeVersion(2)],
    });
    await expectBuildCode(
      makeBuildInput({
        profile: 'archive',
        includeHistory: true,
        history,
        limits: {...limits, maxHistoryVersions: 2},
      }),
      'PayloadTooLarge',
    );
  });
});

describe('checksums and formatting (addendum)', () => {
  it('checksums the exact bytes written for every non-manifest file', async () => {
    const {bytes, manifest} = await buildFlowdoc(
      makeBuildInput({profile: 'archive', includeHistory: true}),
    );
    const files = await readFlowdocZip(bytes, limits);
    expect(Object.keys(manifest.checksums)).not.toContain('manifest.json');
    for (const [path, checksum] of Object.entries(manifest.checksums)) {
      expect(`sha256:${sha256Hex(files.get(path)!)}`, path).toBe(checksum);
    }
  });

  it('serializes JSON with two-space indentation and a single trailing newline', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive', includeHistory: true}));
    const files = await readFlowdocZip(bytes, limits);
    for (const path of ['manifest.json', 'document.json', 'comments.json', 'history.json']) {
      const text = files.get(path)!.toString();
      expect(text, path).toMatch(/\n$/);
      expect(text, path).not.toMatch(/\n\n$/);
      expect(text, path).toContain('\n  ');
    }
    expect(files.get('document.json')!.toString()).toContain('\n    "type": "root"');
  });

  it('emits a manifest our own reader accepts', async () => {
    const {bytes, manifest} = await buildFlowdoc(
      makeBuildInput({profile: 'archive', includeHistory: true}),
    );
    const files = await readFlowdocZip(bytes, limits);
    const parsed = parseManifest(files.get('manifest.json')!, limits);
    expect(parsed.profile).toBe('archive');
    expect(parsed.lexicalVersion).toBe('0.54.0');
    expect(parsed.checksums).toEqual(manifest.checksums);
    expect(parsed.history.included).toBe(true);
  });
});
