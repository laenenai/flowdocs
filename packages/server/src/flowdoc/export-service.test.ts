import {createHash} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';

vi.mock('../db.js', async () => {
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {
    pool: {connect: mocks.connect},
    getDocument: mocks.getDocument,
    getDocumentState: mocks.getDocumentState,
  };
});
vi.mock('../history-db.js', async () => {
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {
    getLatestVersion: mocks.getLatestVersion,
    getLatestVersionMeta: mocks.getLatestVersionMeta,
    listVersionStateMetas: mocks.listVersionStateMetas,
    listVersionStates: mocks.listVersionStates,
  };
});
vi.mock('../comments-db.js', async () => {
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {listCommentThreads: mocks.listCommentThreads};
});
vi.mock('../assets-db.js', async () => {
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {listAssets: mocks.listAssets, getAsset: mocks.getAsset};
});
vi.mock('../assets.js', async () => {
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {readAsset: mocks.readAsset};
});
vi.mock('./audit-db.js', async () => {
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {recordFlowdocTransfer: mocks.recordFlowdocTransfer};
});
vi.mock('./build.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./build.js')>();
  const {exportMocks: mocks} = await import('./export-service.test-helpers.js');
  return {
    ...actual,
    buildFlowdoc: vi.fn(async (input: Parameters<typeof actual.buildFlowdoc>[0]) => {
      const built = await actual.buildFlowdoc(input);
      const padding = mocks.finalZipPadding;
      return padding === 0
        ? built
        : {...built, bytes: Buffer.concat([built.bytes, Buffer.alloc(padding)])};
    }),
  };
});
vi.mock('./parse.js', () => ({FLOWDOC_LEXICAL_VERSION: '0.54.0'}));

import {exportFlowdoc} from './export-service.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {readFlowdocZip} from './zip.js';
import {
  documentId,
  exportMocks,
  imageThread,
  makeActor,
  makeStoredState,
  mockExportDeps,
  twoAssets,
} from './export-service.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);
const actor = makeActor();

async function exportWith(
  deps: ReturnType<typeof mockExportDeps>,
  profile: 'content' | 'archive' = 'archive',
  includeHistory = false,
  overrides: Partial<typeof limits> = {},
) {
  return exportFlowdoc(
    deps.history,
    documentId,
    {profile, includeHistory, limits: {...limits, ...overrides}},
    actor,
  );
}

async function expectCode(promise: Promise<unknown>, code: string) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ${code}`).toBeInstanceOf(FlowdocError);
  expect((caught as FlowdocError).code).toBe(code);
  return caught as FlowdocError;
}

it('uses the latest history version and records its revision', async () => {
  const deps = mockExportDeps({latestVersion: {id: 42, state: makeStoredState()}});
  const result = await exportWith(deps);
  expect(result.manifest.source.revision).toBe(42);
  expect(result.manifest.source.revisionSource).toBe('history');
  expect(deps.history.flush).toHaveBeenCalledWith(documentId);
});

it('falls back to the stored snapshot and records null revision', async () => {
  const deps = mockExportDeps({latestVersion: null, storedState: makeStoredState()});
  const result = await exportWith(deps);
  expect(result.manifest.source.revision).toBeNull();
  expect(result.manifest.source.revisionSource).toBe('stored');
});

it('includes only referenced assets for content', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, assets: twoAssets()});
  const result = await exportWith(deps, 'content');
  expect(result.manifest.assets).toHaveLength(1);
  const files = await readFlowdocZip(result.bytes, limits);
  expect(files.has('comments.json')).toBe(false);
  expect(files.has('history.json')).toBe(false);
});

it('degrades a missing comment image anchor to text with a warning', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, comments: [imageThread('missing-asset-api')]});
  const result = await exportWith(deps);
  expect(result.manifest.warnings).toContain('image comment anchor degraded to text');
  const files = await readFlowdocZip(result.bytes, limits);
  const comments = JSON.parse(files.get('comments.json')!.toString());
  expect(comments.threads[0].anchor).toEqual({kind: 'text'});
});

it('rejects content + includeHistory and missing state', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}});
  await expect(exportWith(deps, 'content', true)).rejects.toThrow(/profile/i);
  const empty = mockExportDeps({latestVersion: null, storedState: null});
  await expect(exportWith(empty)).rejects.toThrow(/state/i);
});

it('truncates history over 200 versions with the D4 flag instead of failing', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, historyVersions: 201});
  const result = await exportWith(deps, 'archive', true);
  expect(result.manifest.history.versions).toBe(200);
  expect(result.manifest.warnings).toContain('history truncated to the latest 200 versions');
  expect(exportMocks.listVersionStates).toHaveBeenCalledWith(documentId, 200, deps.client);
  const files = await readFlowdocZip(result.bytes, limits);
  const history = JSON.parse(files.get('history.json')!.toString());
  expect(history.historyTruncated).toBe(true);
  expect(history.versions.map((v: {index: number}) => v.index)).toEqual(Array.from({length: 200}, (_, i) => i));
  expect(history.versions[0].sourceVersionId).toBe(2);
  expect(history.versions.at(-1).sourceVersionId).toBe(201);
});

it('preflights FLOWDOC_EXPORT_MAX_BYTES before decrypting and names the knob', async () => {
  const deps = mockExportDeps({latestVersion: {id: 1, state: makeStoredState()}, assetBytes: 300_000_000});
  await expect(exportWith(deps)).rejects.toThrow(/FLOWDOC_EXPORT_MAX_BYTES/);
  expect(deps.readAsset).not.toHaveBeenCalled();
});

describe('repeatable-read and bounded decryption', () => {
  it('uses one snapshot client for metadata and releases it before asset reads', async () => {
    const deps = mockExportDeps();
    await exportWith(deps, 'archive', true);

    expect(exportMocks.connect).toHaveBeenCalledTimes(1);
    expect(exportMocks.query).toHaveBeenNthCalledWith(
      1,
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
    );
    expect(exportMocks.getDocument).toHaveBeenNthCalledWith(1, documentId, deps.client);
    expect(exportMocks.getLatestVersionMeta).toHaveBeenCalledWith(documentId, deps.client);
    expect(exportMocks.getLatestVersion).toHaveBeenCalledWith(documentId, deps.client);
    expect(exportMocks.listCommentThreads).toHaveBeenCalledWith(documentId, deps.client);
    expect(exportMocks.listAssets).toHaveBeenCalledWith(documentId, deps.client);
    expect(exportMocks.listVersionStateMetas).toHaveBeenCalledWith(documentId, 201, deps.client);
    expect(exportMocks.listVersionStates).toHaveBeenCalledWith(documentId, 1, deps.client);
    expect(exportMocks.query).toHaveBeenLastCalledWith('COMMIT');
    expect(exportMocks.release).toHaveBeenCalledTimes(1);
    expect(deps.readAsset.mock.invocationCallOrder[0]).toBeGreaterThan(
      exportMocks.release.mock.invocationCallOrder[0]!,
    );
  });

  it('rolls back and releases the snapshot when preflight fails', async () => {
    const deps = mockExportDeps({assetBytes: 300_000_000});
    await expectCode(exportWith(deps), 'PayloadTooLarge');
    expect(exportMocks.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(exportMocks.release).toHaveBeenCalledTimes(1);
  });

  it('preflights history metadata before reading archived states', async () => {
    const deps = mockExportDeps({
      historyVersions: 2,
      historyEncryptedBytes: limits.maxExportBytes,
    });
    await expectCode(
      exportWith(deps, 'archive', true),
      'PayloadTooLarge',
    );
    expect(deps.listVersionStates).not.toHaveBeenCalled();
    expect(deps.readAsset).not.toHaveBeenCalled();
  });

  it('rejects serialized history over maxHistoryBytes after an in-limit metadata preflight', async () => {
    const deps = mockExportDeps({historyVersions: 2});
    const error = await expectCode(
      exportWith(deps, 'archive', true, {maxHistoryBytes: 1}),
      'HistoryTooLarge',
    );
    expect(error.status).toBe(413);
    expect(deps.listVersionStates).toHaveBeenCalledTimes(1);
    expect(deps.readAsset).not.toHaveBeenCalled();
  });

  it('degrades no-history archives with a warning instead of a history file', async () => {
    const deps = mockExportDeps({latestVersion: null, storedState: makeStoredState()});
    const result = await exportWith(deps, 'archive', true);
    expect(result.manifest.history.included).toBe(false);
    expect(result.manifest.warnings).toContain('no history versions available');
    expect(deps.listVersionStates).not.toHaveBeenCalled();
  });
});

describe('post-build export limit', () => {
  it('rejects a built ZIP over maxExportBytes after the preflight passes', async () => {
    const deps = mockExportDeps();
    exportMocks.finalZipPadding = 64 * 1024;
    const error = await expectCode(
      exportWith(deps, 'archive', false, {
        // Far above the metadata estimate, but below the padded builder result.
        maxExportBytes: 32 * 1024,
      }),
      'PayloadTooLarge',
    );

    expect(error.status).toBe(413);
    expect(error.message).toContain('FLOWDOC_EXPORT_MAX_BYTES');
    // Both asset decrypts and the real builder ran before the final size check.
    expect(deps.readAsset).toHaveBeenCalledTimes(2);
    expect(exportMocks.query).toHaveBeenLastCalledWith('COMMIT');
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: 'PayloadTooLarge',
        archiveSha256: null,
        byteSize: null,
      }),
    );
  });
});

describe('integrity, location, audit, and filenames', () => {
  it('fails closed without reading plaintext when a referenced asset is absent', async () => {
    const deps = mockExportDeps({assets: []});
    await expectCode(exportWith(deps), 'AssetIntegrityError');
    expect(deps.readAsset).not.toHaveBeenCalled();
  });

  it('rejects changed asset plaintext before building the archive', async () => {
    const deps = mockExportDeps({readAssetSha256: '0'.repeat(64)});
    await expectCode(exportWith(deps), 'AssetIntegrityError');
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'AssetIntegrityError'}),
    );
  });

  it('returns DocumentMoved and audits failure when the document is deleted', async () => {
    const deps = mockExportDeps({movedDocument: null});
    const error = await expectCode(exportWith(deps), 'DocumentMoved');
    expect(error.status).toBe(409);
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: 'DocumentMoved',
        archiveSha256: null,
        byteSize: null,
      }),
    );
  });

  it('returns DocumentMoved and audits failure on a concurrent bucket/key move', async () => {
    const deps = mockExportDeps({
      movedDocument: {
        id: documentId,
        bucket: 'other-bucket',
        key: 'new-location/document',
        address: 'other-bucket/new-location/document',
        title: 'My MSA',
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T01:00:00.000Z',
      },
    });
    const error = await expectCode(exportWith(deps), 'DocumentMoved');
    expect(error.status).toBe(409);
    expect(exportMocks.getDocument).toHaveBeenCalledTimes(2);
    expect(exportMocks.getDocument).toHaveBeenLastCalledWith(documentId);
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: 'DocumentMoved',
        archiveSha256: null,
        byteSize: null,
      }),
    );
  });

  it('records a complete success audit including the archive hash', async () => {
    const deps = mockExportDeps({latestVersion: {id: 42, state: makeStoredState()}});
    const result = await exportWith(deps);
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledWith({
      requestId: expect.any(String),
      direction: 'export',
      status: 'success',
      errorCode: null,
      documentId,
      bucket: 'acme',
      key: 'contracts/2026/My MSA',
      actorId: actor.id,
      profile: 'archive',
      includeHistory: false,
      formatVersion: 1,
      sourceRevision: 42,
      archiveSha256: createHash('sha256').update(result.bytes).digest('hex'),
      byteSize: result.bytes.length,
      warnings: result.manifest.warnings,
    });
  });

  it('audits missing documents without archive metadata', async () => {
    const deps = mockExportDeps({document: null});
    await expectCode(exportWith(deps), 'NoSuchKey');
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: 'NoSuchKey',
        documentId: null,
        bucket: '',
        key: null,
        archiveSha256: null,
        byteSize: null,
      }),
    );
  });

  it('does not swallow an audit failure', async () => {
    const deps = mockExportDeps();
    exportMocks.recordFlowdocTransfer.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(exportWith(deps)).rejects.toThrow('audit unavailable');
    expect(exportMocks.recordFlowdocTransfer).toHaveBeenCalledTimes(1);
  });

  it('uses a portable bounded slug and a fallback filename', async () => {
    const named = mockExportDeps({
      document: {
        id: documentId,
        bucket: 'acme',
        key: 'key',
        address: 'acme/key',
        title: ` ${'Héllo / '.repeat(20)}World `,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T01:00:00.000Z',
      },
    });
    const result = await exportWith(named);
    expect(result.filename).toMatch(/^[a-z0-9-]{1,80}\.flowdoc$/);
    expect(result.filename).not.toContain('/');
    expect(result.filename.endsWith('-document.flowdoc')).toBe(false);

    const unnamed = mockExportDeps({
      document: {
        id: documentId,
        bucket: 'acme',
        key: 'key',
        address: 'acme/key',
        title: '世界 / ***',
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T01:00:00.000Z',
      },
    });
    expect((await exportWith(unnamed)).filename).toBe('document.flowdoc');
  });
});
