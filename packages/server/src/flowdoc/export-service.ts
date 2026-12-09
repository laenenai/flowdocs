import {createHash, randomUUID} from 'node:crypto';

import type {SerializedEditorState} from 'lexical';
import type {PoolClient} from 'pg';

import {readAsset} from '../assets.js';
import {getAsset, listAssets} from '../assets-db.js';
import type {AssetSummary} from '../assets-types.js';
import type {Actor} from '../auth-types.js';
import type {CommentThread} from '../comments-types.js';
import {listCommentThreads} from '../comments-db.js';
import {listPdfAnnotationsForDocument} from '../pdf-annotations-db.js';
import type {PdfAnnotation} from '../pdf-annotations.js';
import {getDocument, getDocumentState, pool} from '../db.js';
import {
  getLatestVersion,
  getLatestVersionMeta,
  listVersionStateMetas,
  listVersionStates,
  type VersionStateEntry,
  type VersionStateMeta,
} from '../history-db.js';
import type {HistoryRecorder} from '../history.js';
import {readStateAsJSON} from '../seed.js';
import type {DocumentSummary} from '../types.js';
import {
  recordFlowdocTransfer,
  type FlowdocTransferAuditInput,
} from './audit-db.js';
import {annotationLookup} from './annotations.js';
import {buildFlowdoc} from './build.js';
import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import {FLOWDOC_LEXICAL_VERSION} from './parse.js';
import type {
  FlowdocAnnotationsFile,
  FlowdocAssetEntry,
  FlowdocCommentsFile,
  FlowdocCommentThread,
  FlowdocHistoryFile,
  FlowdocManifest,
  FlowdocProfile,
} from './types.js';
import {
  FLOWDOC_ANNOTATIONS_FILE,
  FLOWDOC_ASSETS_DIR,
  FLOWDOC_COMMENTS_FILE,
  FLOWDOC_DOCUMENT_FILE,
  FLOWDOC_HISTORY_FILE,
  FLOWDOC_MANIFEST_FILE,
} from './types.js';

export type ExportFlowdocOptions = {
  profile: FlowdocProfile;
  includeHistory: boolean;
  limits: FlowdocLimits;
  signal?: AbortSignal;
};

export type ExportFlowdocResult = {
  bytes: Buffer;
  manifest: FlowdocManifest;
  filename: string;
};

type ExportAudit = FlowdocTransferAuditInput;

type ExportSnapshot = {
  document: DocumentSummary;
  documentState: SerializedEditorState;
  comments: FlowdocCommentsFile | null;
  annotations: FlowdocAnnotationsFile | null;
  history: FlowdocHistoryFile | null;
  assets: Array<{summary: AssetSummary; entry: FlowdocAssetEntry}>;
  warnings: string[];
};

/**
 * Export one durable document revision. Metadata (including version metadata)
 * comes from one repeatable-read snapshot. Only after the metadata size
 * preflight are kept history states decrypted; asset ciphertext is fetched
 * outside the transaction because object storage is not transactional.
 */
export async function exportFlowdoc(
  history: Pick<HistoryRecorder, 'flush'>,
  documentId: string,
  options: ExportFlowdocOptions,
  actor: Actor,
): Promise<ExportFlowdocResult> {
  const audit: ExportAudit = {
    requestId: randomUUID(),
    direction: 'export',
    status: 'failure',
    errorCode: null,
    documentId: null,
    bucket: '',
    key: null,
    actorId: actor.id,
    profile: options.profile,
    includeHistory: options.includeHistory,
    formatVersion: 1,
    sourceRevision: null,
    archiveSha256: null,
    byteSize: null,
    warnings: [],
  };
  let successAuditStarted = false;

  try {
    if (options.profile === 'content' && options.includeHistory) {
      throw new FlowdocError(
        400,
        'InvalidProfileOption',
        'The content profile cannot include history',
      );
    }

    // Deliberately target only this recorder entry; unrelated pending history
    // must not become part of this request's latency or failure domain.
    await history.flush(documentId);
    const snapshot = await readExportSnapshot(documentId, options, audit);
    const assetBytes = await readSnapshotAssets(documentId, snapshot.assets);
    const exportedAt = new Date().toISOString();
    const built = await buildFlowdoc({
      profile: options.profile,
      source: {
        documentId: snapshot.document.id,
        bucket: snapshot.document.bucket,
        key: snapshot.document.key,
        title: snapshot.document.title,
        createdAt: snapshot.document.createdAt,
        updatedAt: snapshot.document.updatedAt,
        exportedAt,
        revision: audit.sourceRevision,
        revisionSource: audit.sourceRevision === null ? 'stored' : 'history',
        exportedBy: actor,
      },
      lexicalVersion: FLOWDOC_LEXICAL_VERSION,
      document: snapshot.documentState,
      comments: snapshot.comments,
      annotations: snapshot.annotations,
      history: snapshot.history,
      assets: snapshot.assets.map(({entry, summary}, index) => ({
        entry,
        bytes: assetBytes[index]!,
        pageCount: summary.pageCount,
      })),
      warnings: snapshot.warnings,
      limits: options.limits,
    });
    if (built.bytes.length > options.limits.maxExportBytes) {
      throw exportTooLarge(options.limits.maxExportBytes, built.bytes.length);
    }

    // Authorization was evaluated against this bucket/key by the route. An
    // unchanged location keeps a bucket/prefix/doc-scoped token valid; a move
    // or delete fails closed instead of releasing a mixed-location snapshot.
    const currentLocation = await getDocument(documentId);
    if (
      currentLocation === null ||
      currentLocation.bucket !== snapshot.document.bucket ||
      currentLocation.key !== snapshot.document.key
    ) {
      throw new FlowdocError(
        409,
        'DocumentMoved',
        'Document moved or was deleted during export',
      );
    }

    audit.status = 'success';
    audit.archiveSha256 = createHash('sha256').update(built.bytes).digest('hex');
    audit.byteSize = built.bytes.length;
    audit.warnings = built.manifest.warnings;
    successAuditStarted = true;
    await recordFlowdocTransfer(audit);

    return {
      bytes: built.bytes,
      manifest: built.manifest,
      filename: `${slugify(built.manifest.source.title)}.flowdoc`,
    };
  } catch (error) {
    // A failed success audit is the operation failure itself. Do not issue a
    // second audit attempt that could hide the original audit error.
    if (successAuditStarted) {
      throw error;
    }
    audit.status =
      error instanceof FlowdocError && error.status === 403
        ? 'denied'
        : 'failure';
    audit.errorCode = error instanceof FlowdocError ? error.code : null;
    audit.archiveSha256 = null;
    audit.byteSize = null;
    await recordFlowdocTransfer(audit);
    throw error;
  }
}

async function readExportSnapshot(
  documentId: string,
  options: ExportFlowdocOptions,
  audit: ExportAudit,
): Promise<ExportSnapshot> {
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const document = await getDocument(documentId, client);
    if (document === null) {
      throw new FlowdocError(404, 'NoSuchKey', 'Document not found');
    }
    Object.assign(audit, {
      documentId: document.id,
      bucket: document.bucket,
      key: document.key,
    });

    const latestMeta = await getLatestVersionMeta(documentId, client);
    let documentState: SerializedEditorState;
    if (latestMeta === null) {
      const stored = await getDocumentState(documentId, client);
      if (stored === null) {
        throw new FlowdocError(
          500,
          'InternalStateUnavailable',
          'Neither a history revision nor a stored document state is available',
        );
      }
      documentState = readStoredStateAsJSON(stored);
    } else {
      const latest = await getLatestVersion(documentId, client);
      if (latest === null || latest.id !== latestMeta.id) {
        throw stateUnavailable();
      }
      audit.sourceRevision = latest.id;
      documentState = readStoredStateAsJSON(latest.state);
    }

    // One pg client cannot have concurrent queries queued without a pg@8
    // deprecation warning; keep this snapshot's reads sequential.
    const storedComments = options.profile === 'archive'
      ? await listCommentThreads(documentId, client)
      : [];
    // Content still reads live annotations so omission is visible in the
    // export warnings; only archive serializes their contents.
    const storedAnnotations = await listPdfAnnotationsForDocument(documentId, client);
    const allAssets = await listAssets(documentId, client);
    const referencedAssetIds = collectReferencedAssetIds(documentState);
    const byId = new Map(allAssets.map((asset) => [asset.id, asset]));
    for (const assetId of referencedAssetIds) {
      if (!byId.has(assetId)) {
        throw assetIntegrity(`document references missing asset '${assetId}'`);
      }
    }
    const plannedSummaries =
      options.profile === 'content'
        ? allAssets.filter((asset) => referencedAssetIds.has(asset.id))
        : allAssets;
    const assets = plannedSummaries.map((summary) => ({
      summary,
      entry: assetEntry(summary),
    }));

    const warnings: string[] = [];
    if (options.profile === 'content' && storedAnnotations.length > 0) {
      warnings.push('annotations omitted for the content profile');
    }
    const annotations =
      options.profile === 'archive'
        ? exportAnnotations(storedAnnotations, options.limits, warnings)
        : null;
    const comments =
      options.profile === 'archive'
        ? await exportComments(
            documentId,
            storedComments,
            client,
            warnings,
            annotationLookup(annotations),
          )
        : null;

    let historyMetas: VersionStateMeta[] = [];
    let historyTruncated = false;
    if (options.includeHistory) {
      historyMetas = await listVersionStateMetas(
        documentId,
        options.limits.maxHistoryVersions + 1,
        client,
      );
      if (historyMetas.length > options.limits.maxHistoryVersions) {
        historyMetas = historyMetas.slice(-options.limits.maxHistoryVersions);
        historyTruncated = true;
        warnings.push(
          `history truncated to the latest ${options.limits.maxHistoryVersions} versions`,
        );
      }
      if (historyMetas.length === 0) {
        warnings.push('no history versions available');
      }
    }

    assertExportPreflight(
      documentState,
      comments,
      annotations,
      historyMetas,
      historyTruncated,
      assets.map((asset) => asset.entry),
      options.limits,
    );

    let exportedHistory: FlowdocHistoryFile | null = null;
    if (historyMetas.length > 0) {
      // Use the same client so both ciphertext and metadata belong to the
      // snapshot. The helper selects latest N; no discarded state is read.
      const states = await listVersionStates(
        documentId,
        historyMetas.length,
        client,
      );
      assertMatchingVersionIds(historyMetas, states);
      const versions = states.map((version, index) => ({
        index,
        sourceVersionId: version.id,
        actor: version.actor,
        actors: version.actors,
        summary: version.summary,
        createdAt: version.createdAt,
        document: readStoredStateAsJSON(version.state),
      }));
      exportedHistory = historyTruncated
        ? {versions, historyTruncated: true}
        : {versions};
      const historyBytes = serializeJson(exportedHistory);
      if (historyBytes.length > options.limits.maxHistoryBytes) {
        throw new FlowdocError(
          413,
          'HistoryTooLarge',
          `history.json is ${historyBytes.length} bytes, exceeding ` +
            `${options.limits.maxHistoryBytes}`,
        );
      }
      // Metadata ciphertext sizes are only an estimate. Check the real JSON
      // before any asset plaintext or object-storage ciphertext is touched.
      assertExactExportPreflight(
        documentState,
        comments,
        annotations,
        historyBytes.length,
        assets.map((asset) => asset.entry),
        options.limits,
      );
    }

    await client.query('COMMIT');
    committed = true;
    return {
      document,
      documentState,
      comments,
      annotations,
      history: exportedHistory,
      assets,
      warnings,
    };
  } finally {
    try {
      if (!committed) {
        await client.query('ROLLBACK');
      }
    } finally {
      client.release();
    }
  }
}

function exportAnnotations(
  rows: PdfAnnotation[],
  limits: FlowdocLimits,
  warnings: string[],
): FlowdocAnnotationsFile {
  const maximum = Math.min(rows.length, limits.maxCommentThreads);
  const allWithinCount: FlowdocAnnotationsFile = {
    version: 1,
    annotations: rows.slice(0, maximum),
  };
  if (serializeJson(allWithinCount).length <= limits.maxCommentsBytes) {
    if (maximum !== rows.length) {
      warnings.push('annotations truncated to fit export limits');
    }
    return allWithinCount;
  }
  let low = 0;
  let high = maximum;
  let best = -1;
  let file: FlowdocAnnotationsFile = {version: 1, annotations: []};
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate: FlowdocAnnotationsFile = {
      version: 1,
      annotations: rows.slice(0, count),
    };
    if (serializeJson(candidate).length <= limits.maxCommentsBytes) {
      best = count;
      file = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  if (best !== rows.length) {
    warnings.push('annotations truncated to fit export limits');
  }
  return file;
}

async function exportComments(
  documentId: string,
  threads: CommentThread[],
  client: PoolClient,
  warnings: string[],
  annotations: ReadonlyMap<string, {assetId: string; page: number}>,
): Promise<FlowdocCommentsFile> {
  const exported: FlowdocCommentThread[] = [];
  for (const thread of threads) {
    let anchor: FlowdocCommentThread['anchor'] = thread.anchor;
    if (anchor.kind === 'image') {
      const asset = await getAsset(documentId, anchor.assetId, client);
      if (asset === null) {
        anchor = {kind: 'text'};
        warnings.push('image comment anchor degraded to text');
      }
    } else if (anchor.kind === 'pdf') {
      const annotation = annotations.get(anchor.annotationId);
      const asset = annotation === undefined
        ? null
        : await getAsset(documentId, anchor.assetId, client);
      if (
        asset === null ||
        asset.mimeType !== 'application/pdf' ||
        annotation === undefined ||
        annotation.assetId !== anchor.assetId ||
        annotation.page !== anchor.page
      ) {
        anchor = {kind: 'text'};
        warnings.push('pdf comment anchor degraded to text');
      }
    }
    exported.push({
      id: thread.id,
      quote: thread.quote,
      body: thread.body,
      author: thread.author,
      anchor,
      resolved: thread.resolved,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      replies: thread.replies.map((reply) => ({
        id: reply.id,
        body: reply.body,
        author: reply.author,
        createdAt: reply.createdAt,
      })),
    });
  }
  return {threads: exported};
}

async function readSnapshotAssets(
  documentId: string,
  assets: ExportSnapshot['assets'],
): Promise<Buffer[]> {
  const result: Buffer[] = [];
  for (const {entry} of assets) {
    try {
      const decrypted = await readAsset(documentId, entry.id, 'full');
      if (
        decrypted.sha256 !== entry.sha256 ||
        decrypted.byteSize !== entry.byteSize ||
        decrypted.bytes.length !== entry.byteSize
      ) {
        throw assetIntegrity(`asset '${entry.id}' changed during export`);
      }
      result.push(decrypted.bytes);
    } catch (error) {
      if (error instanceof FlowdocError) {
        throw error;
      }
      throw assetIntegrity(`asset '${entry.id}' is unavailable or changed`);
    }
  }
  return result;
}

function assetEntry(asset: AssetSummary): FlowdocAssetEntry {
  return {
    id: asset.id,
    path: `${FLOWDOC_ASSETS_DIR}/${asset.id}${assetExtension(asset.mimeType)}`,
    mimeType: asset.mimeType,
    byteSize: asset.byteSize,
    width: asset.width,
    height: asset.height,
    sha256: asset.sha256,
  };
}

function assetExtension(mimeType: AssetSummary['mimeType']): string {
  switch (mimeType) {
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    case 'image/avif':
      return '.avif';
    case 'application/pdf':
      return '.pdf';
  }
}

function assertExportPreflight(
  document: SerializedEditorState,
  comments: FlowdocCommentsFile | null,
  annotations: FlowdocAnnotationsFile | null,
  historyMetas: VersionStateMeta[],
  historyTruncated: boolean,
  assets: FlowdocAssetEntry[],
  limits: FlowdocLimits,
): void {
  let historyEstimate = 0;
  if (historyMetas.length > 0) {
    const metadata = {
      versions: historyMetas.map((version, index) => ({
        index,
        sourceVersionId: version.id,
        actor: version.actor,
        actors: version.actors,
        summary: version.summary,
        createdAt: version.createdAt,
        document: null,
      })),
      ...(historyTruncated ? {historyTruncated: true} : {}),
    };
    historyEstimate =
      serializeJson(metadata).length +
      historyMetas.reduce((sum, version) => sum + version.encryptedBytes, 0);
  }
  assertExactExportPreflight(
    document,
    comments,
    annotations,
    historyEstimate,
    assets,
    limits,
  );
}

function assertExactExportPreflight(
  document: SerializedEditorState,
  comments: FlowdocCommentsFile | null,
  annotations: FlowdocAnnotationsFile | null,
  historyBytes: number,
  assets: FlowdocAssetEntry[],
  limits: FlowdocLimits,
): void {
  const paths = [
    FLOWDOC_MANIFEST_FILE,
    FLOWDOC_DOCUMENT_FILE,
    ...(comments === null ? [] : [FLOWDOC_COMMENTS_FILE]),
    ...(annotations === null ? [] : [FLOWDOC_ANNOTATIONS_FILE]),
    ...(historyBytes === 0 ? [] : [FLOWDOC_HISTORY_FILE]),
    ...assets.map((asset) => asset.path),
  ];
  // Per-entry local + central headers, plus UTF-8 path bytes. This overhead
  // also leaves room for the not-yet-built manifest rather than counting JSON
  // and asset bodies alone.
  const entryOverhead = paths.reduce(
    (sum, path) => sum + Buffer.byteLength(path, 'utf8') + 512,
    0,
  );
  const estimate =
    serializeJson(document).length +
    (comments === null ? 0 : serializeJson(comments).length) +
    (annotations === null ? 0 : serializeJson(annotations).length) +
    historyBytes +
    assets.reduce((sum, asset) => sum + asset.byteSize, 0) +
    entryOverhead;
  if (estimate > limits.maxExportBytes) {
    throw exportTooLarge(limits.maxExportBytes, estimate);
  }
}

/** Lexical can expose own fields whose value is undefined; the durable JSON
 * representation omits them, while structuredClone (used by validation) does
 * not. Normalize at this boundary so stored Yjs states validate exactly as the
 * document.json bytes that will be written.
 */
function readStoredStateAsJSON(state: Uint8Array): SerializedEditorState {
  return JSON.parse(JSON.stringify(readStateAsJSON(state))) as SerializedEditorState;
}

function collectReferencedAssetIds(state: SerializedEditorState): Set<string> {
  const result = new Set<string>();
  const pending: unknown[] = [state.root];
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const value = pending.pop();
    if (
      typeof value !== 'object' ||
      value === null ||
      visited.has(value)
    ) {
      continue;
    }
    visited.add(value);
    const node = value as {
      type?: unknown;
      assetId?: unknown;
      children?: unknown;
    };
    if (node.type === 'lce-image' && typeof node.assetId === 'string') {
      result.add(node.assetId);
    }
    if (Array.isArray(node.children)) {
      pending.push(...node.children);
    }
  }
  return result;
}

function assertMatchingVersionIds(
  metas: VersionStateMeta[],
  states: VersionStateEntry[],
): void {
  if (
    metas.length !== states.length ||
    metas.some((meta, index) => meta.id !== states[index]?.id)
  ) {
    throw stateUnavailable();
  }
}

function stateUnavailable(): FlowdocError {
  return new FlowdocError(
    500,
    'InternalStateUnavailable',
    'Document history state is unavailable or inconsistent',
  );
}

function assetIntegrity(message: string): FlowdocError {
  return new FlowdocError(
    422,
    'AssetIntegrityError',
    `Invalid image asset: ${message}`,
  );
}

function exportTooLarge(maxExportBytes: number, actualBytes: number): FlowdocError {
  return new FlowdocError(
    413,
    'PayloadTooLarge',
    `Export size ${actualBytes} bytes exceeds ` +
      `FLOWDOC_EXPORT_MAX_BYTES=${maxExportBytes}`,
  );
}

function serializeJson(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function slugify(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug || 'document';
}
