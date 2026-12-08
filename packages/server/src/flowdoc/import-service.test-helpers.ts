// Test-only database, storage, and archive doubles for the import service.
// Production code must never import this file.
//
// `makeImportBytes` builds a real `.flowdoc` with the async `buildFlowdoc`,
// so it is itself async — always `await` it.

import {createHash} from 'node:crypto';
import type {SerializedEditorState} from 'lexical';
import {vi} from 'vitest';

import type {DocumentSummary} from '../types.js';
import {buildFlowdoc} from './build.js';
import {makeBuildDocument, makeBuildInput} from './build.test-helpers.js';
import {makeVersion} from './history.test-helpers.js';
import {makeSource} from './manifest.test-helpers.js';
import type {FlowdocHistoryFile, FlowdocProfile} from './types.js';

/** The flowdoc_imports row id a fresh staging INSERT returns. */
export const IMPORT_ROW_ID = 'a1a1a1a1-0000-4000-8000-0000000000a1';
/** The document a ready (replayed) staging row points at. */
export const REPLAY_DOCUMENT_ID = 'b2b2b2b2-0000-4000-8000-0000000000b2';

/**
 * Deterministic UUIDs in the order `planImport` consumes `generateId`
 * calls: the document id first, then one id per asset, then per thread.
 */
export function deterministicId(call: number): string {
  return `00000000-0000-4000-8000-${call.toString(16).padStart(12, '0')}`;
}

export function makeActor() {
  return {id: 'user_123', name: 'Ada Lovelace', color: '#2563eb'};
}

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export type MakeImportBytesOptions = {
  profile?: FlowdocProfile;
  /** Number of PNG assets written into the archive (0–4). Default 1. */
  assets?: number;
  /** Include `history.json` with two versions (archive only). Default true. */
  includeHistory?: boolean;
  /** Give the newest archived version a far-future timestamp. */
  futureHistory?: boolean;
  /** Add a `blockId` to the paragraph so tests can observe preservation. */
  blockId?: string;
  title?: string;
};

function withBlockId(
  document: SerializedEditorState,
  blockId: string,
): SerializedEditorState {
  const clone = structuredClone(document) as {
    root: {children: Array<Record<string, unknown>>};
  };
  for (const child of clone.root.children) {
    if (child.type === 'paragraph') {
      child.$ = {...(child.$ as object | undefined), blockId};
    }
  }
  return clone as unknown as SerializedEditorState;
}

function makeFixtureHistory(futureHistory: boolean): FlowdocHistoryFile {
  return {
    versions: [
      makeVersion(0, {createdAt: '2020-01-01T00:00:00.000Z'}),
      makeVersion(1, {
        createdAt: futureHistory
          ? '2100-01-01T00:00:00.000Z'
          : '2020-01-02T00:00:00.000Z',
      }),
    ],
  };
}

export async function makeImportBytes(
  options: MakeImportBytesOptions = {},
): Promise<Buffer> {
  const profile = options.profile ?? 'archive';
  const includeHistory = options.includeHistory ?? true;
  const history =
    profile === 'archive' && includeHistory
      ? makeFixtureHistory(options.futureHistory === true)
      : null;
  const document =
    options.blockId === undefined
      ? undefined
      : withBlockId(makeBuildDocument({markIds: ['c-1']}), options.blockId);
  const {bytes} = await buildFlowdoc(
    makeBuildInput({
      profile,
      assets: options.assets ?? 1,
      ...(document === undefined ? {} : {document}),
      history,
      source: makeSource({title: options.title ?? 'Master services agreement'}),
    }),
  );
  return bytes;
}

export function makeExistingDocument(
  overrides: Partial<DocumentSummary> = {},
): DocumentSummary {
  return {
    id: 'cccccccc-0000-4000-8000-0000000000cc',
    bucket: 'acme',
    key: 'contracts/msa',
    address: 'acme/contracts/msa',
    title: 'Existing document',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
    ...overrides,
  };
}

/** One `flowdoc_imports` row, snake_cased as Postgres returns it. */
export type FlowdocImportRowDouble = {
  id: string;
  actor_id: string;
  bucket: string;
  key: string;
  document_id: string | null;
  title: string;
  profile: FlowdocProfile;
  include_history: boolean;
  source_revision: number | null;
  archive_sha256: string;
  status: 'staging' | 'ready' | 'failed';
  error_code: string | null;
  warnings: string[];
  /** The exact Postgres text of updated_at: a lossless generation stamp. */
  updated_at_text: string;
};

/** The generation stamp the row doubles carry by default. */
export const UPDATED_AT_TEXT = '2026-12-05 12:00:00.123456+00';

export const importMocks = {
  connect: vi.fn(),
  query: vi.fn(),
  clientQuery: vi.fn(),
  release: vi.fn(),
  createDocumentRecord: vi.fn(),
  deleteDocumentRecord: vi.fn(),
  getDocument: vi.fn(),
  lookupDocument: vi.fn(),
  storeProcessedAsset: vi.fn(),
  deleteAsset: vi.fn(),
  hardDeleteAsset: vi.fn(),
  listAssets: vi.fn(),
  insertImportedCommentThreads: vi.fn(),
  insertVersionAt: vi.fn(),
  recordFlowdocTransfer: vi.fn(),
  assertBackupReturnAllowedBatch: vi.fn(),
};

export type MockImportDepsOptions = {
  /** Make the Nth storeProcessedAsset call reject (1-based). */
  failAssetAt?: number;
  /** Make the staged document creation reject. */
  createError?: Error;
  /** Destination key already resolves to this document (preflight 409). */
  existingDocument?: DocumentSummary | null;
  /** Row returned when the idempotency INSERT conflicts. */
  idempotencyRow?: FlowdocImportRowDouble;
  /** Make the activation UPDATE documents match zero rows. */
  activationVanished?: boolean;
  /** Make the activation's staging-row UPDATE match zero rows. */
  readyUpdateVanished?: boolean;
  /** Rows the sweep candidate SELECT returns. */
  staleRows?: FlowdocImportRowDouble[];
  /** Rows the sweep retry-phase SELECT returns. */
  retryRows?: Array<{id: string; document_id: string; updated_at_text: string}>;
  /** Make the janitor's stale claim lose the activation race (0 rows). */
  claimWins?: boolean;
  /** Make the claim query reject for this row id (per-candidate failure). */
  failClaimFor?: string;
  /** Make the adoption reset's generation fence match zero rows. */
  resetLosesFence?: boolean;
  /** Make the fenced document-reference clear match zero rows. */
  clearLosesFence?: boolean;
  /** Assets `listAssets` returns during a sweep or adoption cleanup. */
  documentAssets?: Array<{id: string}>;
};

const FIXED_NOW = new Date('2026-12-05T12:00:00.000Z');

const activationClient = {
  query: importMocks.clientQuery,
  release: importMocks.release,
};

function makeSummary(
  id: string,
  bucket: string,
  key: string,
  title: string,
): DocumentSummary {
  return {
    id,
    bucket,
    key,
    address: `${bucket}/${key}`,
    title,
    createdAt: FIXED_NOW.toISOString(),
    updatedAt: FIXED_NOW.toISOString(),
  };
}

/**
 * Reset every import-service double and install routing defaults for the
 * `flowdoc_imports` SQL (pool) and the activation transaction (client).
 */
export function mockImportDeps(options: MockImportDepsOptions = {}) {
  for (const mock of Object.values(importMocks)) {
    mock.mockReset();
  }

  let idCall = 0;
  const generateId = (): string => {
    idCall += 1;
    return deterministicId(idCall);
  };
  const ids = {
    /** planImport consumes the document id first. */
    document: deterministicId(1),
    /** Then one id per planned asset, in manifest order. */
    asset: deterministicId(2),
    secondAsset: deterministicId(3),
    /** With the default one-asset archive, the thread id is call 4. */
    thread: deterministicId(4),
  };

  importMocks.connect.mockResolvedValue(activationClient);
  importMocks.clientQuery.mockImplementation(
    async (sql: string, params: unknown[] = []) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return {rowCount: 0};
      }
      if (sql.includes('UPDATE documents')) {
        if (options.activationVanished === true) {
          return {rows: [], rowCount: 0};
        }
        return {
          rows: [
            {
              id: params[0],
              bucket: params[1],
              key: params[2],
              title: params[3],
              created_at: FIXED_NOW,
              updated_at: FIXED_NOW,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('UPDATE flowdoc_imports')) {
        if (options.readyUpdateVanished === true) {
          return {rowCount: 0};
        }
        return {rowCount: 1};
      }
      return {rows: [], rowCount: 0};
    },
  );

  importMocks.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO flowdoc_imports')) {
      return options.idempotencyRow === undefined
        ? {rows: [{id: IMPORT_ROW_ID}], rowCount: 1}
        : {rows: [], rowCount: 0};
    }
    if (sql.includes('actor_id = $1')) {
      return {
        rows: options.idempotencyRow === undefined ? [] : [options.idempotencyRow],
      };
    }
    if (sql.includes("error_code = 'StaleImportSwept'")) {
      // The janitor's atomic claim. Zero rows means the activation (or
      // another sweeper) won the race.
      if (options.failClaimFor !== undefined && params[0] === options.failClaimFor) {
        throw new Error('claim query failed');
      }
      if (options.claimWins === false) {
        return {rows: [], rowCount: 0};
      }
      const claimed = (options.staleRows ?? []).find((row) => row.id === params[0]);
      return claimed === undefined
        ? {rows: [], rowCount: 0}
        : {rows: [{...claimed}], rowCount: 1};
    }
    if (sql.includes("status = 'staging' AND updated_at < $1")) {
      return {rows: options.staleRows ?? []};
    }
    if (sql.includes('document_id IS NOT NULL')) {
      return {rows: options.retryRows ?? []};
    }
    if (sql.includes("SET status = 'staging'")) {
      return options.resetLosesFence === true
        ? {rows: [], rowCount: 0}
        : {rows: [{id: params[0]}], rowCount: 1};
    }
    if (sql.includes('SET document_id = NULL')) {
      return options.clearLosesFence === true
        ? {rows: [], rowCount: 0}
        : {rowCount: 1};
    }
    if (sql.includes("SET status = 'failed'")) {
      // markImportFailed returns the new generation's updated_at text.
      return {rows: [{updated_at_text: UPDATED_AT_TEXT}], rowCount: 1};
    }
    return {rows: [], rowCount: 0};
  });

  importMocks.createDocumentRecord.mockImplementation(
    async (id: string, bucket: string, key: string, title: string) => {
      if (options.createError !== undefined) {
        throw options.createError;
      }
      return makeSummary(id, bucket, key, title);
    },
  );
  importMocks.deleteDocumentRecord.mockResolvedValue(true);
  importMocks.getDocument.mockResolvedValue(null);
  importMocks.lookupDocument.mockResolvedValue(
    options.existingDocument === undefined ? null : options.existingDocument,
  );

  let assetCall = 0;
  importMocks.storeProcessedAsset.mockImplementation(
    async (
      documentId: string,
      processed: {data: Buffer; mimeType: string; width: number; height: number; sha256: string},
      opts: {assetId?: string},
    ) => {
      assetCall += 1;
      if (options.failAssetAt !== undefined && assetCall === options.failAssetAt) {
        throw new Error(`asset storage failed for asset ${opts.assetId}`);
      }
      return {
        id: opts.assetId,
        documentId,
        mimeType: processed.mimeType,
        byteSize: processed.data.length,
        width: processed.width,
        height: processed.height,
        sha256: processed.sha256,
        createdAt: FIXED_NOW.toISOString(),
        variants: [],
      };
    },
  );
  importMocks.deleteAsset.mockResolvedValue(undefined);
  importMocks.hardDeleteAsset.mockResolvedValue(undefined);
  importMocks.listAssets.mockResolvedValue(options.documentAssets ?? []);
  importMocks.insertImportedCommentThreads.mockResolvedValue(undefined);
  importMocks.insertVersionAt.mockResolvedValue(undefined);
  importMocks.recordFlowdocTransfer.mockResolvedValue(undefined);

  return {
    generateId,
    ids,
    storeProcessedAsset: importMocks.storeProcessedAsset,
    insertImportedCommentThreads: importMocks.insertImportedCommentThreads,
    insertVersionAt: importMocks.insertVersionAt,
    deleteAsset: importMocks.deleteAsset,
    hardDeleteAsset: importMocks.hardDeleteAsset,
    deleteDocumentRecord: importMocks.deleteDocumentRecord,
    createDocumentRecord: importMocks.createDocumentRecord,
    listAssets: importMocks.listAssets,
    recordFlowdocTransfer: importMocks.recordFlowdocTransfer,
    mocks: importMocks,
  };
}
