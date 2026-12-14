import {describe, expect, it} from 'vitest';
import type {SerializedEditorState} from 'lexical';

import {buildFlowdoc} from './build.js';
import {BUILD_ASSET_ID, makeBuildInput} from './build.test-helpers.js';
import {FlowdocError, type FlowdocErrorCode} from './errors.js';
import {makeHistory, makeVersion, makeVersionDocument} from './history.test-helpers.js';
import {readFlowdocLimits, type FlowdocLimits} from './limits.js';
import {
  appendZipEntry,
  editManifest,
  makeJpegBytes,
  rebuildZip,
  removeZipEntry,
  replaceAssetAndRechecksum,
  replaceZipEntry,
  replaceZipEntryAndRechecksum,
} from './parse.test-helpers.js';
import {parseFlowdoc} from './parse.js';
import type {FlowdocHistoryFile} from './types.js';
import {readFlowdocZip} from './zip.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

const ASSET_PATH = `assets/${BUILD_ASSET_ID}.png`;

async function expectParseCode(
  bytes: Buffer,
  code: FlowdocErrorCode,
  limitsOverride: FlowdocLimits = limits,
): Promise<FlowdocError> {
  let caught: unknown;
  try {
    await parseFlowdoc(bytes, limitsOverride);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(FlowdocError);
  expect((caught as FlowdocError).code).toBe(code);
  return caught as FlowdocError;
}

/** One history version whose document carries unknown `$` node state. */
function makeUnknownStateHistory(): FlowdocHistoryFile {
  const versionDocument = makeVersionDocument({}) as unknown as {
    root: {children: Array<{children: Array<Record<string, unknown>>}>};
  };
  versionDocument.root.children[0].children[0].$ = {futureField: true};
  return makeHistory({
    versions: [
      makeVersion(0, {document: versionDocument as unknown as SerializedEditorState}),
    ],
  });
}

it('round-trips a built archive', async () => {
  const {bytes} = await buildFlowdoc(
    makeBuildInput({profile: 'archive', includeHistory: true}),
  );
  const parsed = await parseFlowdoc(bytes, limits);
  expect(parsed.manifest.profile).toBe('archive');
  expect(parsed.document.root.type).toBe('root');
  expect(parsed.assets.get(BUILD_ASSET_ID)).toMatchObject({
    processed: {mimeType: 'image/png'},
  });
  expect(parsed.assets.get(BUILD_ASSET_ID)?.entry.path).toBe(ASSET_PATH);
  expect(parsed.comments?.threads.map((thread) => thread.id)).toEqual(['c-1']);
  expect(parsed.history?.versions).toHaveLength(2);
  expect(parsed.warnings).toEqual([]);
});

it('rejects a tampered document checksum', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  const files = await readFlowdocZip(bytes, limits);
  const document = JSON.parse(files.get('document.json')!.toString());
  document.root.children[0].children[0].text = 'Tampered';
  const tampered = await rebuildZip({
    ...Object.fromEntries(files),
    'document.json': Buffer.from(JSON.stringify(document)),
  });
  const error = await expectParseCode(tampered, 'ChecksumMismatch');
  expect(error.message).toMatch(/checksum/i);
});

it('rejects undeclared files and missing required files', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  const patched = await appendZipEntry(bytes, 'notes.txt', Buffer.from('x'));
  await expectParseCode(patched, 'UnexpectedEntry');
  await expectParseCode(await removeZipEntry(bytes, 'manifest.json'), 'MissingEntry');
  await expectParseCode(await removeZipEntry(bytes, 'document.json'), 'MissingEntry');
  await expectParseCode(await removeZipEntry(bytes, 'comments.json'), 'MissingEntry');
  await expectParseCode(await removeZipEntry(bytes, ASSET_PATH), 'MissingEntry');
});

it('rejects a manifest/asset MIME mismatch after the manifest checksum is made valid', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
  const patched = await replaceAssetAndRechecksum(
    bytes,
    ASSET_PATH,
    await makeJpegBytes(),
  );
  const error = await expectParseCode(patched, 'AssetIntegrityError');
  expect(error.message).toMatch(/mime/i);
});

it('rejects a content profile that carries comments', async () => {
  const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
  const patched = await appendZipEntry(
    bytes,
    'comments.json',
    Buffer.from('{"threads":[]}'),
  );
  await expectParseCode(patched, 'UnexpectedEntry');
});

describe('ZIP discipline (addendum)', () => {
  it('rejects an unexpected entry before any other read or check', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
    // document.json fails its checksum and would fail later, and it is
    // required — but the undeclared entry must be refused first.
    const tampered = await replaceZipEntry(
      bytes,
      'document.json',
      Buffer.from('{}\n'),
    );
    await expectParseCode(
      await appendZipEntry(tampered, 'notes.txt', Buffer.from('x')),
      'UnexpectedEntry',
    );
    // The unexpected check also precedes the missing-entry check.
    const missing = await removeZipEntry(bytes, 'document.json');
    await expectParseCode(
      await appendZipEntry(missing, 'notes.txt', Buffer.from('x')),
      'UnexpectedEntry',
    );
  });

  it('rejects a content manifest that declares comments included, even with no file', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
    const patched = await editManifest(bytes, (manifest) => {
      manifest.comments = {included: true, file: 'comments.json', count: 0};
    });
    await expectParseCode(patched, 'InvalidManifest');
  });

  it('does not mutate the input buffer', async () => {
    const {bytes} = await buildFlowdoc(
      makeBuildInput({profile: 'archive', includeHistory: true}),
    );
    const before = Buffer.from(bytes);
    await parseFlowdoc(bytes, limits);
    expect(Buffer.compare(bytes, before)).toBe(0);
  });
});

describe('bytes, checksums, and JSON (addendum)', () => {
  it('enforces the inflated byte size caps', async () => {
    const {bytes} = await buildFlowdoc(
      makeBuildInput({profile: 'archive', includeHistory: true}),
    );
    await expectParseCode(bytes, 'PayloadTooLarge', {...limits, maxManifestBytes: 1});
    await expectParseCode(bytes, 'PayloadTooLarge', {...limits, maxDocumentBytes: 1});
    await expectParseCode(bytes, 'PayloadTooLarge', {...limits, maxCommentsBytes: 1});
    await expectParseCode(bytes, 'PayloadTooLarge', {...limits, maxHistoryBytes: 1});
  });

  it('rejects checksum keys that are missing or extra', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
    const missing = await editManifest(bytes, (manifest) => {
      delete manifest.checksums['document.json'];
    });
    await expectParseCode(missing, 'InvalidManifest');
    const extra = await editManifest(bytes, (manifest) => {
      manifest.checksums['assets/ghost.png'] = `sha256:${'0'.repeat(64)}`;
    });
    await expectParseCode(extra, 'InvalidManifest');
  });

  it('wraps UTF-8 and JSON failures in the section error code', async () => {
    const {bytes} = await buildFlowdoc(
      makeBuildInput({profile: 'archive', includeHistory: true}),
    );
    const badUtf8 = await replaceZipEntryAndRechecksum(
      bytes,
      'document.json',
      Buffer.from([0x22, 0xff, 0xfe, 0x22]),
    );
    expect((await expectParseCode(badUtf8, 'InvalidDocument')).message).toMatch(/utf-8/i);
    const badComments = await replaceZipEntryAndRechecksum(
      bytes,
      'comments.json',
      Buffer.from('{"threads": nope}'),
    );
    await expectParseCode(badComments, 'InvalidComments');
    const badHistory = await replaceZipEntryAndRechecksum(
      bytes,
      'history.json',
      Buffer.from('{"versions":'),
    );
    await expectParseCode(badHistory, 'InvalidHistory');
  });
});

describe('ordering of validation (addendum)', () => {
  it('strips content marks first and warns exactly once', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'content'}));
    const files = await readFlowdocZip(bytes, limits);
    const document = JSON.parse(files.get('document.json')!.toString());
    document.root.children[0].children[0].$ = {markIds: ['c-1', 'c-2']};
    const marked = await replaceZipEntryAndRechecksum(
      bytes,
      'document.json',
      Buffer.from(`${JSON.stringify(document, null, 2)}\n`),
    );
    const parsed = await parseFlowdoc(marked, limits);
    expect(JSON.stringify(parsed.document)).not.toContain('markIds');
    expect(parsed.warnings).toEqual(['comment marks stripped for the content profile']);
  });

  it('forwards history validation warnings', async () => {
    const {bytes} = await buildFlowdoc(
      makeBuildInput({
        profile: 'archive',
        includeHistory: true,
        history: makeUnknownStateHistory(),
      }),
    );
    const parsed = await parseFlowdoc(bytes, limits);
    expect(
      parsed.warnings.some((warning) =>
        warning.includes("unknown node state 'futureField'"),
      ),
    ).toBe(true);
  });

  it('enforces maxWarnings on the aggregate', async () => {
    const {bytes} = await buildFlowdoc(
      makeBuildInput({
        profile: 'archive',
        includeHistory: true,
        warnings: ['export note'],
        history: makeUnknownStateHistory(),
      }),
    );
    await expectParseCode(bytes, 'PayloadTooLarge', {...limits, maxWarnings: 1});
  });
});

describe('assets (addendum)', () => {
  it('rejects a manifest asset whose byteSize or sha256 does not match the bytes', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
    const badSize = await editManifest(bytes, (manifest) => {
      manifest.assets[0].byteSize += 1;
    });
    await expectParseCode(badSize, 'AssetIntegrityError');
    const badSha = await editManifest(bytes, (manifest) => {
      manifest.assets[0].sha256 = '0'.repeat(64);
    });
    await expectParseCode(badSha, 'AssetIntegrityError');
  });

  it('enforces the cumulative processed-pixel budget', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive', assets: 2}));
    await expectParseCode(bytes, 'PayloadTooLarge', {...limits, maxTotalPixels: 16});
    const parsed = await parseFlowdoc(bytes, {...limits, maxTotalPixels: 32});
    expect(parsed.assets.size).toBe(2);
  });
});

describe('warnings (addendum)', () => {
  it('warns when the manifest lexicalVersion is newer than the reader', async () => {
    const {bytes} = await buildFlowdoc(
      makeBuildInput({profile: 'archive', lexicalVersion: '99.0.0'}),
    );
    const parsed = await parseFlowdoc(bytes, limits);
    expect(
      parsed.warnings.some(
        (warning) => warning.includes('99.0.0') && warning.includes('newer'),
      ),
    ).toBe(true);
  });

  it('carries unknown optional feature warnings through', async () => {
    const {bytes} = await buildFlowdoc(makeBuildInput({profile: 'archive'}));
    const patched = await editManifest(bytes, (manifest) => {
      manifest.features['x-future'] = true;
    });
    const parsed = await parseFlowdoc(patched, limits);
    expect(parsed.warnings).toContain('unknown optional feature x-future');
  });
});
