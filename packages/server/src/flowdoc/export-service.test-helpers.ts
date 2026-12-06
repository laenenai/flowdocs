// Test-only database, storage, and transaction doubles for the export service.
// Production code must never import this file.

import {createHash} from 'node:crypto';
import type {SerializedEditorState} from 'lexical';
import {vi} from 'vitest';

import type {CommentThread} from '../comments-types.js';
import {createYStateFromJSON} from '../seed.js';
import {
  BUILD_ASSET_ID,
  makeAssetEntry,
  makeBuildDocument,
  PNG_BYTES,
} from './build.test-helpers.js';

export const documentId = '11111111-1111-4111-8111-111111111111';
const SECOND_ASSET_ID = '23333333-3333-4333-8333-333333333333';

export function makeActor() {
  return {id: 'user_123', name: 'Ada Lovelace', color: '#2563eb'};
}

export function makeStoredState(): Uint8Array {
  return createYStateFromJSON(makeExportDocument());
}

function makeExportDocument(): SerializedEditorState {
  return makeBuildDocument({assetId: BUILD_ASSET_ID, markIds: []});
}

type AssetSummary = ReturnType<typeof makeAssetSummary>;

function makeAssetSummary(
  id: string,
  byteSize = PNG_BYTES.byteLength,
): {
  id: string;
  documentId: string;
  mimeType: 'image/png';
  byteSize: number;
  width: number;
  height: number;
  sha256: string;
  createdAt: string;
  variants: [];
} {
  const entry = makeAssetEntry({id, path: `assets/${id}.png`, byteSize});
  return {
    id,
    documentId,
    mimeType: 'image/png',
    byteSize,
    width: entry.width,
    height: entry.height,
    sha256: entry.sha256,
    createdAt: '2026-12-05T00:00:00.000Z',
    variants: [],
  };
}

export function twoAssets(assetBytes?: number): AssetSummary[] {
  return [
    makeAssetSummary(BUILD_ASSET_ID, assetBytes),
    makeAssetSummary(SECOND_ASSET_ID, assetBytes),
  ];
}

export function imageThread(assetId: string): CommentThread {
  return {
    id: 'thread-image',
    documentId,
    quote: '',
    body: 'Pinned comment',
    author: makeActor(),
    anchor: {kind: 'image', assetId, x: 0.25, y: 0.75},
    blockId: null,
    blocking: false,
    blockingMarkedBy: null,
    blockingMarkedAt: null,
    resolved: false,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
    replies: [],
  };
}

function makeDocument(overrides: Record<string, unknown> = {}) {
  return {
    id: documentId,
    bucket: 'acme',
    key: 'contracts/2026/My MSA',
    address: 'acme/contracts/2026/My MSA',
    title: 'My MSA',
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T01:00:00.000Z',
    ...overrides,
  };
}

export const exportMocks = {
  connect: vi.fn(),
  query: vi.fn(),
  release: vi.fn(),
  getDocument: vi.fn(),
  getDocumentState: vi.fn(),
  getLatestVersion: vi.fn(),
  getLatestVersionMeta: vi.fn(),
  listVersionStateMetas: vi.fn(),
  listVersionStates: vi.fn(),
  listCommentThreads: vi.fn(),
  listAssets: vi.fn(),
  getAsset: vi.fn(),
  readAsset: vi.fn(),
  recordFlowdocTransfer: vi.fn(),
  finalZipPadding: 0,
};

export type MockExportDepsOptions = {
  latestVersion?: {id: number; state: Uint8Array} | null;
  storedState?: Uint8Array | null;
  assets?: AssetSummary[];
  comments?: CommentThread[];
  historyVersions?: number;
  historyEncryptedBytes?: number;
  assetBytes?: number;
  readAssetSha256?: string;
  readAssetError?: Error;
  document?: ReturnType<typeof makeDocument> | null;
  movedDocument?: ReturnType<typeof makeDocument> | null;
};

function historyFixture(
  count: number,
  state: Uint8Array,
  encryptedBytes = state.byteLength,
) {
  return Array.from({length: count}, (_, offset) => {
    const id = offset + 1;
    return {
      id,
      actor: makeActor(),
      actors: [makeActor()],
      summary: `Version ${id}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, offset)).toISOString(),
      encryptedBytes,
      state,
    };
  });
}

export function mockExportDeps(options: MockExportDepsOptions = {}) {
  exportMocks.finalZipPadding = 0;
  for (const mock of Object.values(exportMocks)) {
    if (typeof mock === 'function') {
      mock.mockReset();
    }
  }

  const latestVersion =
    options.latestVersion === undefined
      ? {id: 42, state: makeStoredState()}
      : options.latestVersion;
  const storedState =
    options.storedState === undefined ? makeStoredState() : options.storedState;
  const assets = options.assets ?? twoAssets(options.assetBytes);
  const comments = options.comments ?? [];
  const historyCount =
    options.historyVersions ?? (latestVersion === null ? 0 : 1);
  const history = historyFixture(
    historyCount,
    latestVersion?.state ?? storedState ?? makeStoredState(),
    options.historyEncryptedBytes,
  ).map((version, index) =>
    historyCount === 1 && latestVersion !== null
      ? {...version, id: latestVersion.id}
      : {...version, id: options.historyVersions === undefined ? latestVersion?.id ?? index + 1 : index + 1},
  );
  const document = options.document === undefined ? makeDocument() : options.document;
  const client = {
    query: exportMocks.query,
    release: exportMocks.release,
  };

  exportMocks.connect.mockResolvedValue(client);
  exportMocks.query.mockResolvedValue({rows: []});
  exportMocks.getDocument.mockResolvedValue(document);
  exportMocks.getDocumentState.mockResolvedValue(storedState);
  exportMocks.getLatestVersion.mockResolvedValue(latestVersion);
  exportMocks.getLatestVersionMeta.mockResolvedValue(
    latestVersion === null
      ? null
      : {
          id: latestVersion.id,
          encryptedBytes: latestVersion.state.byteLength,
        },
  );
  exportMocks.listVersionStateMetas.mockImplementation(
    async (_documentId: string, limit: number) =>
      history.slice(-limit).map(({state: _state, ...meta}) => meta),
  );
  exportMocks.listVersionStates.mockImplementation(
    async (_documentId: string, limit: number) =>
      history.slice(-limit).map(({encryptedBytes: _encryptedBytes, ...version}) => version),
  );
  exportMocks.listCommentThreads.mockResolvedValue(comments);
  exportMocks.listAssets.mockResolvedValue(assets);
  exportMocks.getAsset.mockImplementation(
    async (_documentId: string, assetId: string) =>
      assets.find((asset) => asset.id === assetId) ?? null,
  );
  exportMocks.readAsset.mockImplementation(
    async (_documentId: string, assetId: string) => {
      if (options.readAssetError !== undefined) {
        throw options.readAssetError;
      }
      const asset = assets.find((candidate) => candidate.id === assetId);
      if (asset === undefined) {
        throw new Error('Asset not found');
      }
      return {
        bytes: PNG_BYTES,
        mimeType: asset.mimeType,
        sha256: options.readAssetSha256 ?? createHash('sha256').update(PNG_BYTES).digest('hex'),
        byteSize: PNG_BYTES.byteLength,
        asset,
      };
    },
  );
  exportMocks.recordFlowdocTransfer.mockResolvedValue(undefined);

  if (options.movedDocument !== undefined) {
    exportMocks.getDocument
      .mockResolvedValueOnce(document)
      .mockResolvedValueOnce(options.movedDocument);
  }

  return {
    history: {flush: vi.fn().mockResolvedValue(undefined)},
    readAsset: exportMocks.readAsset,
    listVersionStates: exportMocks.listVersionStates,
    client,
    mocks: exportMocks,
  };
}
