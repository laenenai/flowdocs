import {describe, expect, it, vi} from 'vitest';

vi.mock('../db.js', async () => {
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {
    pool: {connect: importMocks.connect, query: importMocks.query},
    createDocumentRecord: importMocks.createDocumentRecord,
    deleteDocumentRecord: importMocks.deleteDocumentRecord,
    getDocument: importMocks.getDocument,
  };
});
vi.mock('../buckets-db.js', async () => {
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {lookupDocument: importMocks.lookupDocument};
});
vi.mock('../assets.js', async (importOriginal) => {
  // Keep the real `processImage` (the parser needs it) and only replace the
  // persistence entry points the import service consumes.
  const actual = await importOriginal<typeof import('../assets.js')>();
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {
    ...actual,
    storeProcessedAsset: importMocks.storeProcessedAsset,
    deleteAsset: importMocks.deleteAsset,
  };
});
vi.mock('../assets-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../assets-db.js')>();
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {
    ...actual,
    hardDeleteAsset: importMocks.hardDeleteAsset,
    listAssets: importMocks.listAssets,
  };
});
vi.mock('../comments-db.js', async () => {
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {insertImportedCommentThreads: importMocks.insertImportedCommentThreads};
});
vi.mock('../history-db.js', async () => {
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {insertVersionAt: importMocks.insertVersionAt};
});
vi.mock('./audit-db.js', async () => {
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {recordFlowdocTransfer: importMocks.recordFlowdocTransfer};
});
vi.mock('../tree/activity-store.js', async () => {
  const {importMocks} = await import('./import-service.test-helpers.js');
  return {assertBackupReturnAllowedBatch: importMocks.assertBackupReturnAllowedBatch};
});

import {readStateAsJSON} from '../seed.js';
import {AccessDeniedError} from '../types.js';
import {
  FLOWDOC_IMPORT_SWEEP_INTERVAL_MS,
  FLOWDOC_STAGING_KEY_PREFIX,
  importFlowdoc,
  startFlowdocImportJanitor,
  sweepStaleImports,
} from './import-service.js';
import {FlowdocError} from './errors.js';
import {readFlowdocLimits} from './limits.js';
import {
  IMPORT_ROW_ID,
  REPLAY_DOCUMENT_ID,
  UPDATED_AT_TEXT,
  deterministicId,
  makeActor,
  makeExistingDocument,
  makeImportBytes,
  mockImportDeps,
  sha256Hex,
  type FlowdocImportRowDouble,
} from './import-service.test-helpers.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

const ACTOR = makeActor();

function importOptions(
  deps: ReturnType<typeof mockImportDeps>,
  overrides: Record<string, unknown> = {},
) {
  return {
    bucket: 'acme',
    key: 'contracts/msa',
    includeHistory: false,
    mode: 'new' as const,
    limits,
    generateId: deps.generateId,
    ...overrides,
  };
}

function sql(calls: unknown[][]): string[] {
  return calls.map((call) => String(call[0]));
}

it('creates a new document with remapped ids and preserved block ids', async () => {
  const deps = mockImportDeps();
  const result = await importFlowdoc(await makeImportBytes({profile: 'archive'}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: true, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor());
  expect(result.document.id).toBe(deps.ids.document);
  expect(deps.storeProcessedAsset).toHaveBeenCalledWith(result.document.id, expect.anything(), expect.objectContaining({assetId: deps.ids.asset}));
  expect(deps.insertImportedCommentThreads).toHaveBeenCalled();
  expect(deps.insertVersionAt).toHaveBeenCalledTimes(3); // 2 archived + 1 current
});

it.each(['tree-content','export','asset','comment'] as const)('rejects a tombstoned %s before any staging or media write',async (kind) => {
  const deps = mockImportDeps();
  deps.mocks.assertBackupReturnAllowedBatch.mockImplementation(async (inputs: Array<{resourceKind: string}>) => {
    if (inputs.some((input) => input.resourceKind === kind)) throw new Error('BackupReturnTombstonedResource');
  });
  await expect(importFlowdoc(await makeImportBytes({profile: 'archive'}),importOptions(deps),ACTOR))
    .rejects.toMatchObject({code: 'BackupReturnTombstonedResource'});
  expect(deps.createDocumentRecord).not.toHaveBeenCalled();
  expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
  expect(sql(deps.mocks.query.mock.calls).some((statement) => statement.includes('INSERT INTO flowdoc_imports'))).toBe(false);
});

it('checks the source comment thread locator, not the remapped destination id', async () => {
  const deps = mockImportDeps();
  await importFlowdoc(
    await makeImportBytes({profile: 'archive'}),
    importOptions(deps),
    ACTOR,
  );
  expect(deps.mocks.assertBackupReturnAllowedBatch).toHaveBeenCalledTimes(1);
  const admissions = deps.mocks.assertBackupReturnAllowedBatch.mock.calls[0]![0] as Array<{resourceKind: string;resourceLocator: string}>;
  expect(admissions.filter((input) => input.resourceKind === 'comment')).toEqual([
    {
      resourceKind: 'comment',
      resourceLocator: '11111111-1111-4111-8111-111111111111/c-1',
    },
  ]);
});

it('rolls back assets and the document when a later asset fails', async () => {
  const deps = mockImportDeps({failAssetAt: 2});
  await expect(importFlowdoc(await makeImportBytes({profile: 'archive', assets: 2}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor())).rejects.toThrow(/storage/i);
  expect(deps.deleteAsset).toHaveBeenCalledTimes(1);
  expect(deps.hardDeleteAsset).toHaveBeenCalledTimes(1);
  expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(deps.ids.document);
});

it('does not write anything when the destination key exists', async () => {
  const deps = mockImportDeps({createError: new FlowdocError(409, 'KeyAlreadyExists', 'exists')});
  await expect(importFlowdoc(await makeImportBytes({profile: 'archive'}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor())).rejects.toThrow(/exists/i);
  expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
  expect(deps.insertImportedCommentThreads).not.toHaveBeenCalled();
});

it('skips history when includeHistory is false and warns', async () => {
  const deps = mockImportDeps();
  const result = await importFlowdoc(await makeImportBytes({profile: 'archive', includeHistory: true}), {
    bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: 'new', limits,
    generateId: deps.generateId,
  }, makeActor());
  expect(result.warnings).toContain('history skipped by request');
  expect(deps.insertVersionAt).toHaveBeenCalledTimes(1); // current only
});

it('rejects replace and merge before parsing', async () => {
  const deps = mockImportDeps();
  for (const mode of ['replace', 'merge'] as const) {
    await expect(importFlowdoc(await makeImportBytes({profile: 'archive'}), {
      bucket: 'acme', key: 'contracts/msa', includeHistory: false, mode: mode as any, limits,
      generateId: deps.generateId,
    }, makeActor())).rejects.toThrow(/mode/i);
  }
  expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
});

describe('staging and activation', () => {
  it('creates the document under the reserved staging key and activates it in one transaction', async () => {
    const deps = mockImportDeps();
    const bytes = await makeImportBytes({profile: 'archive'});
    const result = await importFlowdoc(
      bytes,
      importOptions(deps),
      ACTOR,
    );

    // The hidden row: final bucket and title, staging key namespace.
    expect(deps.createDocumentRecord).toHaveBeenCalledWith(
      deps.ids.document,
      'acme',
      `${FLOWDOC_STAGING_KEY_PREFIX}${IMPORT_ROW_ID}`,
      'Master services agreement',
      expect.any(Uint8Array),
    );
    // The staging row is written after parse/plan, before the document.
    const stagingInsert = deps.mocks.query.mock.calls.find(([statement]) =>
      String(statement).includes('INSERT INTO flowdoc_imports'),
    );
    expect(stagingInsert).toBeDefined();
    expect(stagingInsert![1]).toEqual([
      expect.any(String),
      ACTOR.id,
      null,
      'acme',
      'contracts/msa',
      deps.ids.document,
      'Master services agreement',
      'archive',
      false,
      42,
      sha256Hex(bytes),
    ]);
    expect(String(stagingInsert![0])).toContain(
      'ON CONFLICT (actor_id, idempotency_key)',
    );

    // Activation is a single transaction: move the document, flip the row.
    const clientSql = sql(deps.mocks.clientQuery.mock.calls);
    expect(clientSql[0]).toBe('BEGIN');
    expect(clientSql[1]).toContain('UPDATE documents');
    expect(deps.mocks.clientQuery.mock.calls[1]![1]).toEqual([
      deps.ids.document,
      'acme',
      'contracts/msa',
      'Master services agreement',
    ]);
    expect(clientSql[2]).toContain("SET status = 'ready'");
    expect(deps.mocks.clientQuery.mock.calls[2]![1]).toEqual([
      deps.ids.document,
      JSON.stringify(result.warnings),
      IMPORT_ROW_ID,
    ]);
    expect(clientSql[3]).toBe('COMMIT');

    // The returned summary describes the final, visible location.
    expect(result.document).toEqual({
      id: deps.ids.document,
      bucket: 'acme',
      key: 'contracts/msa',
      address: 'acme/contracts/msa',
      title: 'Master services agreement',
      createdAt: '2026-12-05T12:00:00.000Z',
      updatedAt: '2026-12-05T12:00:00.000Z',
    });
    expect(result.manifest.profile).toBe('archive');
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'import',
        status: 'success',
        errorCode: null,
        documentId: deps.ids.document,
        bucket: 'acme',
        key: 'contracts/msa',
        actorId: ACTOR.id,
        profile: 'archive',
        includeHistory: false,
        formatVersion: 1,
        sourceRevision: 42,
        archiveSha256: sha256Hex(bytes),
        byteSize: bytes.length,
        warnings: result.warnings,
      }),
    );
  });

  it('preserves block ids through the imported state', async () => {
    const deps = mockImportDeps();
    await importFlowdoc(
      await makeImportBytes({profile: 'archive', blockId: 'import-block-1'}),
      importOptions(deps, {includeHistory: true}),
      ACTOR,
    );
    const finalState = deps.mocks.insertVersionAt.mock.calls.at(-1)![4] as Uint8Array;
    const paragraph = readStateAsJSON(finalState).root.children[0] as {
      $?: {blockId?: string};
    };
    expect(paragraph.$?.blockId).toBe('import-block-1');
  });

  it('rejects a destination key inside the staging namespace', async () => {
    const deps = mockImportDeps();
    await expect(
      importFlowdoc(
        await makeImportBytes({profile: 'archive'}),
        importOptions(deps, {key: `${FLOWDOC_STAGING_KEY_PREFIX}contracts/msa`}),
        ACTOR,
      ),
    ).rejects.toMatchObject({status: 400, code: 'InvalidKey'});
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
    expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'InvalidKey'}),
    );
  });

  it('preflights the destination key before any content write', async () => {
    const deps = mockImportDeps({existingDocument: makeExistingDocument()});
    await expect(
      importFlowdoc(
        await makeImportBytes({profile: 'archive'}),
        importOptions(deps),
        ACTOR,
      ),
    ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});
    expect(deps.mocks.lookupDocument).toHaveBeenCalledWith('acme', 'contracts/msa');
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
    expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
    expect(deps.insertVersionAt).not.toHaveBeenCalled();
    // The staging row was created, then flipped to failed.
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes('INSERT INTO flowdoc_imports'),
      ),
    ).toBe(true);
    const failed = deps.mocks.query.mock.calls.find(([statement]) =>
      String(statement).includes("SET status = 'failed'"),
    );
    expect(failed![1]).toEqual([IMPORT_ROW_ID, 'KeyAlreadyExists']);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'KeyAlreadyExists'}),
    );
  });

  it('maps an activation bucket-key conflict to 409 and rolls everything back', async () => {
    const deps = mockImportDeps();
    deps.mocks.clientQuery.mockImplementation(async (statement: string) => {
      if (String(statement).includes('UPDATE documents')) {
        throw Object.assign(new Error('duplicate key value'), {
          code: '23505',
          constraint: 'documents_bucket_key_idx',
        });
      }
      return {rowCount: 0};
    });
    await expect(
      importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
    ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});
    expect(deps.deleteAsset).toHaveBeenCalledTimes(1);
    expect(deps.hardDeleteAsset).toHaveBeenCalledTimes(1);
    expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(deps.ids.document);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'KeyAlreadyExists'}),
    );
  });

  it('fails when the staged document vanishes before activation', async () => {
    const deps = mockImportDeps({activationVanished: true});
    await expect(
      importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
    ).rejects.toMatchObject({code: 'InternalStateUnavailable'});
    expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(deps.ids.document);
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes("SET status = 'failed'"),
      ),
    ).toBe(true);
  });

  it('fails and rolls back when the janitor claimed the staging row before activation', async () => {
    const deps = mockImportDeps({readyUpdateVanished: true});
    await expect(
      importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
    ).rejects.toMatchObject({code: 'InternalStateUnavailable'});
    expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(deps.ids.document);
    // The in-request failure path still audits; the janitor keeps its claim.
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes("SET status = 'failed'"),
      ),
    ).toBe(true);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: 'InternalStateUnavailable',
      }),
    );
  });

  it('keeps the published document and ready row when the success audit fails', async () => {
    const deps = mockImportDeps();
    deps.mocks.recordFlowdocTransfer.mockRejectedValueOnce(
      new Error('audit unavailable'),
    );
    await expect(
      importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
    ).rejects.toThrow('audit unavailable');
    // Activation committed: nothing is rolled back and the row stays ready.
    expect(deps.deleteAsset).not.toHaveBeenCalled();
    expect(deps.hardDeleteAsset).not.toHaveBeenCalled();
    expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes("SET status = 'failed'"),
      ),
    ).toBe(false);
    expect(sql(deps.mocks.clientQuery.mock.calls)).toContain('COMMIT');
    // Exactly one audit attempt (the failed success audit); no second one.
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledTimes(1);
  });
});

describe('idempotency', () => {
  const idemRow = (
    overrides: Partial<FlowdocImportRowDouble>,
  ): FlowdocImportRowDouble => ({
    id: IMPORT_ROW_ID,
    actor_id: ACTOR.id,
    bucket: 'acme',
    key: 'contracts/msa',
    document_id: REPLAY_DOCUMENT_ID,
    title: 'Master services agreement',
    profile: 'archive',
    include_history: false,
    source_revision: 42,
    archive_sha256: '0'.repeat(64),
    status: 'ready',
    error_code: null,
    warnings: [],
    updated_at_text: UPDATED_AT_TEXT,
    ...overrides,
  });

  it('replays a ready import with the same key and archive bytes', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        archive_sha256: sha256Hex(bytes),
        warnings: ['stored warning'],
      }),
    });
    deps.mocks.getDocument.mockResolvedValue(
      makeExistingDocument({id: REPLAY_DOCUMENT_ID}),
    );
    const result = await importFlowdoc(
      bytes,
      importOptions(deps, {idempotencyKey: 'idem-1'}),
      ACTOR,
    );
    expect(result.document.id).toBe(REPLAY_DOCUMENT_ID);
    expect(result.warnings).toEqual(['stored warning']);
    expect(result.manifest.profile).toBe('archive');
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
    expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
    expect(deps.insertVersionAt).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'success',
        documentId: REPLAY_DOCUMENT_ID,
        warnings: ['stored warning'],
      }),
    );
  });

  it('rejects a same-key replay of different archive bytes', async () => {
    const deps = mockImportDeps({idempotencyRow: idemRow({})});
    await expect(
      importFlowdoc(
        await makeImportBytes({profile: 'archive'}),
        importOptions(deps, {idempotencyKey: 'idem-1'}),
        ACTOR,
      ),
    ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
    expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'KeyAlreadyExists'}),
    );
  });

  it('rejects a same-key import that is still staging', async () => {
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        status: 'staging',
        document_id: null,
        archive_sha256: '0'.repeat(64),
      }),
    });
    await expect(
      importFlowdoc(
        await makeImportBytes({profile: 'archive'}),
        importOptions(deps, {idempotencyKey: 'idem-1'}),
        ACTOR,
      ),
    ).rejects.toThrow(/in progress/i);
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
  });

  it('adopts and resets a failed row for the same key', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        status: 'failed',
        document_id: null,
        archive_sha256: 'f'.repeat(64),
        error_code: 'AssetIntegrityError',
      }),
    });
    const result = await importFlowdoc(
      bytes,
      importOptions(deps, {idempotencyKey: 'idem-1'}),
      ACTOR,
    );
    const reset = deps.mocks.query.mock.calls.find(([statement]) =>
      String(statement).includes("SET status = 'staging'"),
    );
    expect(reset).toBeDefined();
    // The reset is generation-fenced: only the failed row as it was read
    // (document_id + updated_at) may be adopted.
    expect(String(reset![0])).toContain('document_id IS NOT DISTINCT FROM $10');
    expect(String(reset![0])).toContain('updated_at = $11');
    expect(reset![1]).toEqual([
      IMPORT_ROW_ID,
      'acme',
      'contracts/msa',
      deps.ids.document,
      'Master services agreement',
      'archive',
      false,
      42,
      sha256Hex(bytes),
      null,
      UPDATED_AT_TEXT,
    ]);
    // The retried import stages under the adopted row's id.
    expect(deps.createDocumentRecord).toHaveBeenCalledWith(
      deps.ids.document,
      'acme',
      `${FLOWDOC_STAGING_KEY_PREFIX}${IMPORT_ROW_ID}`,
      'Master services agreement',
      expect.any(Uint8Array),
    );
    expect(result.document.id).toBe(deps.ids.document);
  });

  it('cleans the previous hidden document before adopting a failed row', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        status: 'failed',
        document_id: 'old-hidden-doc',
        archive_sha256: 'f'.repeat(64),
        error_code: 'AssetIntegrityError',
      }),
    });
    const result = await importFlowdoc(
      bytes,
      importOptions(deps, {idempotencyKey: 'idem-1'}),
      ACTOR,
    );
    expect(deps.listAssets).toHaveBeenCalledWith('old-hidden-doc');
    expect(deps.deleteDocumentRecord).toHaveBeenCalledWith('old-hidden-doc');
    expect(result.document.id).toBe(deps.ids.document);
  });

  it('refuses to adopt a failed row whose previous document cannot be cleaned', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        status: 'failed',
        document_id: 'old-hidden-doc',
        archive_sha256: 'f'.repeat(64),
      }),
    });
    deps.mocks.deleteDocumentRecord.mockRejectedValueOnce(
      new Error('delete failed'),
    );
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        importFlowdoc(
          bytes,
          importOptions(deps, {idempotencyKey: 'idem-1'}),
          ACTOR,
        ),
      ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});
      expect(deps.createDocumentRecord).not.toHaveBeenCalled();
      // No reset: the row stays failed so a later retry can adopt it.
      expect(
        deps.mocks.query.mock.calls.some(([statement]) =>
          String(statement).includes("SET status = 'staging'"),
        ),
      ).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('stores the new request metadata when adopting a failed row', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        status: 'failed',
        document_id: null,
        archive_sha256: 'f'.repeat(64),
        bucket: 'acme',
        key: 'contracts/msa',
        title: 'Master services agreement',
      }),
    });
    const result = await importFlowdoc(
      bytes,
      importOptions(deps, {
        idempotencyKey: 'idem-1',
        key: 'contracts/renewed',
        title: 'Renewed MSA',
      }),
      ACTOR,
    );
    const reset = deps.mocks.query.mock.calls.find(([statement]) =>
      String(statement).includes("SET status = 'staging'"),
    );
    expect(reset).toBeDefined();
    expect(reset![1]).toEqual([
      IMPORT_ROW_ID,
      'acme',
      'contracts/renewed',
      deps.ids.document,
      'Renewed MSA',
      'archive',
      false,
      42,
      sha256Hex(bytes),
      null,
      UPDATED_AT_TEXT,
    ]);
    expect(result.document.key).toBe('contracts/renewed');
    expect(result.document.title).toBe('Renewed MSA');
  });

  it('refuses a delayed adoption when the failed row changed since it was read', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({
        status: 'failed',
        document_id: 'old-hidden-doc',
        archive_sha256: 'f'.repeat(64),
      }),
      resetLosesFence: true,
    });
    await expect(
      importFlowdoc(bytes, importOptions(deps, {idempotencyKey: 'idem-1'}), ACTOR),
    ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});
    // The stale generation was not overwritten and no second attempt was
    // staged underneath the newer row state.
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
    expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'KeyAlreadyExists'}),
    );
  });

  it('returns the published document when replayed after a lost success audit', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps();
    deps.mocks.recordFlowdocTransfer.mockRejectedValueOnce(
      new Error('audit unavailable'),
    );
    await expect(
      importFlowdoc(bytes, importOptions(deps, {idempotencyKey: 'idem-1'}), ACTOR),
    ).rejects.toThrow('audit unavailable');
    expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();

    // The second request with the same key finds the ready row and
    // replays the published document.
    deps.mocks.query
      .mockImplementationOnce(async () => ({rows: [], rowCount: 0}))
      .mockImplementationOnce(async () => ({
        rows: [
          idemRow({
            archive_sha256: sha256Hex(bytes),
            document_id: REPLAY_DOCUMENT_ID,
            warnings: ['replayed warning'],
          }),
        ],
      }));
    deps.mocks.getDocument.mockResolvedValue(
      makeExistingDocument({id: REPLAY_DOCUMENT_ID}),
    );
    const replayed = await importFlowdoc(
      bytes,
      importOptions(deps, {idempotencyKey: 'idem-1'}),
      ACTOR,
    );
    expect(replayed.document.id).toBe(REPLAY_DOCUMENT_ID);
    expect(replayed.warnings).toEqual(['replayed warning']);
    // Only the first attempt wrote content; the replay audited its success.
    expect(deps.storeProcessedAsset).toHaveBeenCalledTimes(1);
    expect(deps.insertVersionAt).toHaveBeenCalledTimes(1);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledTimes(2);
  });

  it('rejects a same-key replay for a different bucket or explicit key', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const otherBucket = mockImportDeps({
      idempotencyRow: idemRow({
        archive_sha256: sha256Hex(bytes),
        bucket: 'other-bucket',
      }),
    });
    await expect(
      importFlowdoc(
        bytes,
        importOptions(otherBucket, {idempotencyKey: 'idem-1'}),
        ACTOR,
      ),
    ).rejects.toMatchObject({status: 409, code: 'KeyAlreadyExists'});
    expect(otherBucket.storeProcessedAsset).not.toHaveBeenCalled();

    const otherKey = mockImportDeps({
      idempotencyRow: idemRow({
        archive_sha256: sha256Hex(bytes),
        key: 'contracts/elsewhere',
      }),
    });
    let error: unknown;
    try {
      await importFlowdoc(
        bytes,
        importOptions(otherKey, {idempotencyKey: 'idem-1'}),
        ACTOR,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({status: 409, code: 'KeyAlreadyExists'});
    expect((error as FlowdocError).message).toContain('another destination');
    expect(otherKey.storeProcessedAsset).not.toHaveBeenCalled();
  });

  it('always creates a fresh staging row without an idempotency key', async () => {
    const deps = mockImportDeps();
    await importFlowdoc(
      await makeImportBytes({profile: 'archive'}),
      importOptions(deps),
      ACTOR,
    );
    const inserts = deps.mocks.query.mock.calls.filter(([statement]) =>
      String(statement).includes('INSERT INTO flowdoc_imports'),
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0]![1]![2]).toBeNull();
    expect(inserts[0]![1]![5]).toBe(deps.ids.document);
  });

  it('returns 404 when a replayed document was deleted since', async () => {
    const bytes = await makeImportBytes({profile: 'archive'});
    const deps = mockImportDeps({
      idempotencyRow: idemRow({archive_sha256: sha256Hex(bytes)}),
    });
    deps.mocks.getDocument.mockResolvedValue(null);
    await expect(
      importFlowdoc(
        bytes,
        importOptions(deps, {idempotencyKey: 'idem-1'}),
        ACTOR,
      ),
    ).rejects.toMatchObject({status: 404, code: 'NoSuchKey'});
    // The ready row must not be flipped to failed by this request.
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes("SET status = 'failed'"),
      ),
    ).toBe(false);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'NoSuchKey'}),
    );
  });
});

describe('history handling', () => {
  it('clamps a future history timestamp to now and warns once per version', async () => {
    const deps = mockImportDeps();
    const result = await importFlowdoc(
      await makeImportBytes({profile: 'archive', futureHistory: true}),
      importOptions(deps, {includeHistory: true}),
      ACTOR,
    );
    expect(result.warnings).toContain('future history timestamp clamped');
    expect(result.warnings.filter((w) => w === 'future history timestamp clamped'))
      .toHaveLength(1);

    const calls = deps.mocks.insertVersionAt.mock.calls;
    expect(calls).toHaveLength(3);
    // The past version keeps its original timestamp...
    expect(new Date(calls[0]![5] as Date).toISOString()).toBe(
      '2020-01-01T00:00:00.000Z',
    );
    // ...the future one is clamped to (roughly) now.
    const clamped = calls[1]![5] as Date;
    expect(clamped.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(clamped.getTime()).toBeLessThanOrEqual(Date.now());
    // The final "Imported from FlowDoc" version is always appended.
    expect(calls[2]![3]).toBe('Imported from FlowDoc');
    expect(calls[2]![1]).toEqual(ACTOR);
    expect(calls[2]![2]).toEqual([ACTOR]);
  });

  it('imports the content profile without comments or archived history', async () => {
    const deps = mockImportDeps();
    const result = await importFlowdoc(
      await makeImportBytes({profile: 'content'}),
      importOptions(deps),
      ACTOR,
    );
    expect(result.warnings).toContain('history skipped by request');
    expect(deps.insertImportedCommentThreads).not.toHaveBeenCalled();
    expect(deps.insertVersionAt).toHaveBeenCalledTimes(1);
    expect(deps.storeProcessedAsset).toHaveBeenCalledWith(
      deps.ids.document,
      expect.anything(),
      expect.objectContaining({assetId: deps.ids.asset}),
    );
  });

  it('remaps comment thread ids away from the source ids', async () => {
    const deps = mockImportDeps();
    await importFlowdoc(
      await makeImportBytes({profile: 'archive'}),
      importOptions(deps, {includeHistory: true}),
      ACTOR,
    );
    expect(deps.insertImportedCommentThreads).toHaveBeenCalledWith(
      deps.ids.document,
      [expect.objectContaining({id: deterministicId(3), quote: 'See the image'})],
    );
  });
});

describe('failure accounting', () => {
  it('marks the staging row failed and audits the failure when an asset fails', async () => {
    const deps = mockImportDeps({failAssetAt: 2});
    const bytes = await makeImportBytes({profile: 'archive', assets: 2});
    await expect(
      importFlowdoc(bytes, importOptions(deps), ACTOR),
    ).rejects.toThrow(/storage/i);
    const failed = deps.mocks.query.mock.calls.filter(([statement]) =>
      String(statement).includes("SET status = 'failed'"),
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]![1]).toEqual([IMPORT_ROW_ID, null]);
    expect(String(failed[0]![0])).toContain('RETURNING updated_at::text');
    // The rollback succeeded, so the row's document reference is dropped —
    // fenced on the generation markImportFailed just returned.
    const clear = deps.mocks.query.mock.calls.find(([statement]) =>
      String(statement).includes('SET document_id = NULL'),
    );
    expect(clear![1]).toEqual([IMPORT_ROW_ID, deps.ids.document, UPDATED_AT_TEXT]);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: null,
        documentId: deps.ids.document,
        bucket: 'acme',
        key: 'contracts/msa',
        archiveSha256: sha256Hex(bytes),
        byteSize: bytes.length,
      }),
    );
  });

  it('does not roll back a document that was never created', async () => {
    const deps = mockImportDeps({
      createError: new FlowdocError(409, 'KeyAlreadyExists', 'exists'),
    });
    await expect(
      importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
    ).rejects.toThrow(/exists/i);
    expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
    expect(deps.deleteAsset).not.toHaveBeenCalled();
    expect(deps.hardDeleteAsset).not.toHaveBeenCalled();
    // The staging row still transitions to failed.
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes("SET status = 'failed'"),
      ),
    ).toBe(true);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({status: 'failure', errorCode: 'KeyAlreadyExists'}),
    );
  });

  it('audits a parse failure with the pre-parse defaults', async () => {
    const deps = mockImportDeps();
    await expect(
      importFlowdoc(Buffer.from('not a zip archive'), importOptions(deps), ACTOR),
    ).rejects.toMatchObject({code: 'InvalidZip'});
    expect(deps.createDocumentRecord).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failure',
        errorCode: 'InvalidZip',
        documentId: null,
        bucket: 'acme',
        key: null,
        profile: 'archive',
        includeHistory: false,
        byteSize: Buffer.byteLength('not a zip archive'),
      }),
    );
  });

  it('still throws the original error when the failure audit write fails', async () => {
    const deps = mockImportDeps({failAssetAt: 1});
    deps.mocks.recordFlowdocTransfer.mockRejectedValueOnce(
      new Error('audit unavailable'),
    );
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(
        importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
      ).rejects.toThrow(/storage/i);
      expect(warn).toHaveBeenCalled();
      expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(deps.ids.document);
    } finally {
      warn.mockRestore();
    }
  });

  it('retains the document reference when the in-request cleanup fails partway', async () => {
    const bytes = await makeImportBytes({profile: 'archive', assets: 2});
    const deps = mockImportDeps({failAssetAt: 2});
    deps.mocks.deleteAsset.mockRejectedValueOnce(new Error('asset cleanup failed'));
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await expect(importFlowdoc(bytes, importOptions(deps), ACTOR))
        .rejects.toThrow(/storage/i);
      // Only the first asset was created before the failure, so only it is
      // rolled back; its removal fails, so the document is kept for the
      // janitor retry phase instead of being deleted underneath it.
      expect(deps.deleteAsset).toHaveBeenCalledTimes(1);
      expect(deps.hardDeleteAsset).toHaveBeenCalledTimes(1);
      expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
      const failed = deps.mocks.query.mock.calls.filter(([statement]) =>
        String(statement).includes("SET status = 'failed'"),
      );
      expect(failed).toHaveLength(1);
      expect(failed[0]![1]).toEqual([IMPORT_ROW_ID, null]);
      expect(
        deps.mocks.query.mock.calls.some(([statement]) =>
          String(statement).includes('SET document_id = NULL'),
        ),
      ).toBe(false);
      expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
        expect.objectContaining({status: 'failure', errorCode: null}),
      );
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('classifies an access-denied failure as denied', async () => {
    const deps = mockImportDeps();
    deps.mocks.lookupDocument.mockRejectedValueOnce(
      new AccessDeniedError('Token is not valid for this bucket'),
    );
    await expect(
      importFlowdoc(await makeImportBytes({profile: 'archive'}), importOptions(deps), ACTOR),
    ).rejects.toMatchObject({status: 403, code: 'AccessDenied'});
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'denied',
        errorCode: 'AccessDenied',
        bucket: 'acme',
        key: 'contracts/msa',
      }),
    );
    expect(deps.storeProcessedAsset).not.toHaveBeenCalled();
  });
});

describe('sweepStaleImports', () => {
  const staleRow = (
    overrides: Partial<FlowdocImportRowDouble> = {},
  ): FlowdocImportRowDouble => ({
    id: IMPORT_ROW_ID,
    actor_id: ACTOR.id,
    bucket: 'acme',
    key: 'contracts/msa',
    document_id: 'dddddddd-0000-4000-8000-0000000000dd',
    title: 'Abandoned import',
    profile: 'archive',
    include_history: false,
    source_revision: 7,
    archive_sha256: 'a'.repeat(64),
    status: 'staging',
    error_code: null,
    warnings: [],
    updated_at_text: UPDATED_AT_TEXT,
    ...overrides,
  });

  const SWEEP_NOW = new Date('2026-12-05T12:00:00.000Z');
  const SWEEP_CUTOFF = new Date('2026-12-05T11:00:00.000Z');

  function findSql(
    deps: ReturnType<typeof mockImportDeps>,
    needle: string,
  ): unknown[] {
    const call = deps.mocks.query.mock.calls.find(([statement]) =>
      String(statement).includes(needle),
    );
    expect(call, `expected SQL containing ${needle}`).toBeDefined();
    return call!;
  }

  it('claims stale rows atomically, then audits and cleans them', async () => {
    const row = staleRow();
    const deps = mockImportDeps({
      staleRows: [row],
      documentAssets: [{id: 'asset-1'}, {id: 'asset-2'}],
    });
    const swept = await sweepStaleImports({now: SWEEP_NOW});
    expect(swept).toBe(1);

    // Stale-only candidate selection with a cutoff 60 minutes back. The
    // second parameter is the optional id scope (null = global sweep).
    const [selectSql, selectParams] = deps.mocks.query.mock.calls[0]!;
    expect(String(selectSql)).toContain("status = 'staging'");
    expect(String(selectSql)).toContain('updated_at < $1');
    expect(selectParams).toEqual([SWEEP_CUTOFF, null]);

    // The claim is atomic: staging → failed with the staleness guard, so
    // a concurrently activating import wins or loses whole.
    const claim = findSql(deps, "error_code = 'StaleImportSwept'");
    expect(String(claim[0])).toContain("SET status = 'failed', error_code = 'StaleImportSwept'");
    expect(String(claim[0])).toContain('RETURNING');
    expect(String(claim[0])).toContain('updated_at::text');
    expect(claim[1]).toEqual([row.id, SWEEP_CUTOFF]);

    // The claim is audited exactly once.
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledTimes(1);
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: 'import',
        status: 'failure',
        errorCode: 'StaleImportSwept',
        documentId: row.document_id,
        bucket: 'acme',
        key: 'contracts/msa',
        actorId: ACTOR.id,
        profile: 'archive',
        includeHistory: false,
        sourceRevision: 7,
        archiveSha256: 'a'.repeat(64),
      }),
    );

    // Cleanup order after the claim: assets (deleteAsset then
    // hardDeleteAsset), then the document, then the reference is cleared.
    expect(deps.listAssets).toHaveBeenCalledWith(row.document_id);
    expect(deps.deleteAsset).toHaveBeenCalledTimes(2);
    expect(deps.hardDeleteAsset).toHaveBeenCalledTimes(2);
    expect(
      deps.deleteAsset.mock.invocationCallOrder[0],
    ).toBeLessThan(deps.hardDeleteAsset.mock.invocationCallOrder[0]!);
    expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(row.document_id);
    expect(
      deps.deleteAsset.mock.invocationCallOrder[1],
    ).toBeLessThan(deps.deleteDocumentRecord.mock.invocationCallOrder[0]!);
    // The clear is generation-fenced: only the claim's own captured
    // document reference and updated_at may be cleared.
    const clear = findSql(deps, 'SET document_id = NULL');
    expect(String(clear[0])).toContain('document_id IS NOT DISTINCT FROM $2');
    expect(String(clear[0])).toContain('updated_at = $3');
    expect(clear[1]).toEqual([row.id, row.document_id, UPDATED_AT_TEXT]);
  });

  it('keeps the document and its reference when asset enumeration fails', async () => {
    const row = staleRow();
    const deps = mockImportDeps({
      staleRows: [row],
      retryRows: [{id: row.id, document_id: row.document_id!, updated_at_text: UPDATED_AT_TEXT}],
    });
    deps.mocks.listAssets.mockRejectedValue(new Error('assets unavailable'));
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const swept = await sweepStaleImports({now: SWEEP_NOW});
      // The claim won and was audited, but nothing was deleted.
      expect(swept).toBe(1);
      expect(deps.recordFlowdocTransfer).toHaveBeenCalledTimes(1);
      expect(deps.deleteAsset).not.toHaveBeenCalled();
      expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
      expect(
        deps.mocks.query.mock.calls.some(([statement]) =>
          String(statement).includes('SET document_id = NULL'),
        ),
      ).toBe(false);
      expect(warn).toHaveBeenCalled();

      // Storage recovers: a later sweep finishes the cleanup via the
      // retry phase and only then clears the fenced reference.
      deps.mocks.listAssets.mockReset();
      deps.mocks.listAssets.mockResolvedValue([]);
      deps.mocks.query.mockClear();
      // Nothing is stale anymore; only the retry phase runs.
      deps.mocks.query.mockImplementationOnce(async () => ({rows: []}));
      const second = await sweepStaleImports({now: SWEEP_NOW});
      expect(second).toBe(0);
      expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(row.document_id);
      const clear = findSql(deps, 'SET document_id = NULL');
      expect(clear[1]).toEqual([row.id, row.document_id, UPDATED_AT_TEXT]);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not treat a generation-fence miss on the clear as success', async () => {
    const row = staleRow();
    const deps = mockImportDeps({
      staleRows: [row],
      clearLosesFence: true,
    });
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const swept = await sweepStaleImports({now: SWEEP_NOW});
      expect(swept).toBe(1);
      expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(row.document_id);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"errorCode":"FlowdocSweepFailed"'));
    } finally {
      warn.mockRestore();
    }
  });

  it('continues past a candidate whose claim query fails', async () => {
    const rowA = staleRow({id: 'row-a', document_id: 'doc-a'});
    const rowB = staleRow({id: 'row-b', document_id: 'doc-b'});
    const deps = mockImportDeps({staleRows: [rowA, rowB], failClaimFor: 'row-a'});
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const swept = await sweepStaleImports({now: SWEEP_NOW});
      // row-a's claim failed; row-b was still claimed, audited, cleaned.
      expect(swept).toBe(1);
      expect(deps.recordFlowdocTransfer).toHaveBeenCalledTimes(1);
      expect(deps.deleteDocumentRecord).toHaveBeenCalledWith('doc-b');
      expect(deps.deleteDocumentRecord).not.toHaveBeenCalledWith('doc-a');
      // The retry phase still ran after the failed candidate.
      expect(
        sql(deps.mocks.query.mock.calls).some((statement) =>
          statement.includes('document_id IS NOT NULL'),
        ),
      ).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('skips a row whose activation won the claim race', async () => {
    const row = staleRow();
    const deps = mockImportDeps({staleRows: [row], claimWins: false});
    const swept = await sweepStaleImports({now: SWEEP_NOW});
    expect(swept).toBe(0);
    expect(deps.deleteAsset).not.toHaveBeenCalled();
    expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).not.toHaveBeenCalled();
    expect(
      deps.mocks.query.mock.calls.some(([statement]) =>
        String(statement).includes('SET document_id = NULL'),
      ),
    ).toBe(false);
  });

  it('sweeps a stale row whose document_id is null without touching assets', async () => {
    const deps = mockImportDeps({staleRows: [staleRow({document_id: null})]});
    const swept = await sweepStaleImports({now: SWEEP_NOW});
    expect(swept).toBe(1);
    expect(deps.listAssets).not.toHaveBeenCalled();
    expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).toHaveBeenCalledWith(
      expect.objectContaining({documentId: null, errorCode: 'StaleImportSwept'}),
    );
  });

  it('touches nothing when no staging row is stale', async () => {
    const deps = mockImportDeps({staleRows: []});
    const swept = await sweepStaleImports({now: SWEEP_NOW});
    expect(swept).toBe(0);
    expect(deps.deleteAsset).not.toHaveBeenCalled();
    expect(deps.deleteDocumentRecord).not.toHaveBeenCalled();
    expect(deps.recordFlowdocTransfer).not.toHaveBeenCalled();
  });

  it('honors a custom staleness window', async () => {
    const deps = mockImportDeps({staleRows: []});
    await sweepStaleImports({now: SWEEP_NOW, olderThanMs: 5 * 60 * 1000});
    // Cutoff five minutes back; the second parameter is the optional id
    // scope, null for a global (production) sweep.
    expect(deps.mocks.query.mock.calls[0]![1]).toEqual([
      new Date('2026-12-05T11:55:00.000Z'),
      null,
    ]);
  });

  it('retries a failed cleanup in the same sweep and clears the reference on success', async () => {
    const row = staleRow();
    const deps = mockImportDeps({
      staleRows: [row],
      retryRows: [
        {id: row.id, document_id: row.document_id!, updated_at_text: UPDATED_AT_TEXT},
      ],
    });
    deps.mocks.deleteDocumentRecord.mockRejectedValueOnce(
      new Error('delete failed'),
    );
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const swept = await sweepStaleImports({now: SWEEP_NOW});
      // The claim still won and was audited; the cleanup is retried.
      expect(swept).toBe(1);
      expect(deps.recordFlowdocTransfer).toHaveBeenCalledTimes(1);
      expect(deps.deleteDocumentRecord).toHaveBeenCalledTimes(2);
      const clear = findSql(deps, 'SET document_id = NULL');
      expect(clear[1]).toEqual([row.id, row.document_id, UPDATED_AT_TEXT]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the document reference when cleanup keeps failing', async () => {
    const row = staleRow();
    const deps = mockImportDeps({
      staleRows: [row],
      retryRows: [
        {id: row.id, document_id: row.document_id!, updated_at_text: UPDATED_AT_TEXT},
      ],
    });
    deps.mocks.deleteDocumentRecord.mockRejectedValue(new Error('delete failed'));
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const swept = await sweepStaleImports({now: SWEEP_NOW});
      expect(swept).toBe(1);
      expect(deps.deleteDocumentRecord).toHaveBeenCalledTimes(2);
      expect(
        deps.mocks.query.mock.calls.some(([statement]) =>
          String(statement).includes('SET document_id = NULL'),
        ),
      ).toBe(false);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('retries a leftover failed row without re-auditing it', async () => {
    const row = staleRow({id: 'leftover-row', status: 'failed'});
    const deps = mockImportDeps({
      retryRows: [
        {id: row.id, document_id: row.document_id!, updated_at_text: UPDATED_AT_TEXT},
      ],
    });
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const swept = await sweepStaleImports({now: SWEEP_NOW});
      expect(swept).toBe(0);
      expect(deps.deleteDocumentRecord).toHaveBeenCalledWith(row.document_id);
      expect(deps.recordFlowdocTransfer).not.toHaveBeenCalled();
      const clear = findSql(deps, 'SET document_id = NULL');
      expect(clear[1]).toEqual([row.id, row.document_id, UPDATED_AT_TEXT]);
    } finally {
      warn.mockRestore();
    }
  });

  it('scopes both sweep phases to the requested import ids', async () => {
    const row = staleRow();
    const deps = mockImportDeps({
      staleRows: [row],
      retryRows: [
        {id: row.id, document_id: row.document_id!, updated_at_text: UPDATED_AT_TEXT},
      ],
    });
    const swept = await sweepStaleImports({
      now: SWEEP_NOW,
      importIds: [row.id, 'unrelated-row'],
    });
    expect(swept).toBe(1);

    // The claim-phase candidates and the retry-phase leftovers are both
    // narrowed by the id scope; production callers pass null and sweep
    // globally.
    const candidate = findSql(deps, "status = 'staging' AND updated_at < $1");
    expect(String(candidate[0])).toContain(
      '$2::text[] IS NULL OR id = ANY($2::text[])',
    );
    expect(candidate[1]).toEqual([SWEEP_CUTOFF, [row.id, 'unrelated-row']]);
    const retry = findSql(deps, 'document_id IS NOT NULL');
    expect(String(retry[0])).toContain('$1::text[] IS NULL OR id = ANY($1::text[])');
    expect(retry[1]).toEqual([[row.id, 'unrelated-row']]);
  });
});

describe('startFlowdocImportJanitor', () => {
  it('runs once immediately, repeats on the interval, and stops', async () => {
    vi.useFakeTimers();
    try {
      const deps = mockImportDeps({staleRows: []});
      const stop = startFlowdocImportJanitor(FLOWDOC_IMPORT_SWEEP_INTERVAL_MS);
      // The immediate sweep issued its candidate SELECT synchronously; its
      // retry-phase SELECT follows once the (empty) loop resolves.
      expect(deps.mocks.query).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(FLOWDOC_IMPORT_SWEEP_INTERVAL_MS);
      expect(deps.mocks.query).toHaveBeenCalledTimes(4);
      stop();
      await vi.advanceTimersByTimeAsync(FLOWDOC_IMPORT_SWEEP_INTERVAL_MS * 2);
      expect(deps.mocks.query).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not crash the process when a sweep fails', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const deps = mockImportDeps({staleRows: []});
      deps.mocks.query.mockRejectedValueOnce(new Error('db down'));
      const stop = startFlowdocImportJanitor(FLOWDOC_IMPORT_SWEEP_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(FLOWDOC_IMPORT_SWEEP_INTERVAL_MS);
      // The failed immediate sweep stopped at its first query; the next
      // interval sweep ran normally.
      expect(deps.mocks.query).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalled();
      stop();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});
