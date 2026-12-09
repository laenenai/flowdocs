import {createHash} from 'node:crypto';
import type {SerializedEditorState} from 'lexical';

import {
  annotationLookup,
  assertContentProfileAnnotationsAbsent,
  validateAnnotationsFile,
} from './annotations.js';
import {validateCommentsFile} from './comments.js';
import {validateDocumentState} from './document.js';
import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import {buildManifest} from './manifest.js';
import type {
  FlowdocAnnotationsFile,
  FlowdocAssetEntry,
  FlowdocCommentsFile,
  FlowdocHistoryFile,
  FlowdocHistoryVersion,
  FlowdocManifest,
  FlowdocProfile,
  FlowdocSource,
} from './types.js';
import {
  FLOWDOC_ANNOTATIONS_FILE,
  FLOWDOC_COMMENTS_FILE,
  FLOWDOC_DOCUMENT_FILE,
  FLOWDOC_HISTORY_FILE,
  FLOWDOC_MANIFEST_FILE,
} from './types.js';
import {type FlowdocZipEntry, writeFlowdocZip} from './zip.js';

/**
 * Everything the pure export builder needs. The export service (Task 11)
 * assembles this from the database and object storage; the builder never
 * reads them itself. `lexicalVersion` is the server's pinned Lexical version
 * and is recorded in the manifest verbatim.
 */
export type BuildFlowdocInput = {
  profile: FlowdocProfile;
  source: FlowdocSource;
  lexicalVersion: string;
  document: SerializedEditorState;
  /** Ignored (forced to null) for the `content` profile. */
  comments: FlowdocCommentsFile | null;
  /** Archive writes an empty versioned file when this is omitted. */
  annotations?: FlowdocAnnotationsFile | null;
  /** Ignored (forced to null) for the `content` profile. */
  history: FlowdocHistoryFile | null;
  assets: Array<{
    entry: FlowdocAssetEntry;
    bytes: Buffer;
    pageCount?: number | null;
  }>;
  /** Export-time notes, preserved in order; builder-derived warnings follow. */
  warnings: string[];
  limits: FlowdocLimits;
};

export type BuildFlowdocResult = {
  bytes: Buffer;
  manifest: FlowdocManifest;
};

/** Paths an asset may never take, per the builder addendum. */
const RESERVED_ASSET_PATHS: ReadonlySet<string> = new Set([
  FLOWDOC_MANIFEST_FILE,
  FLOWDOC_DOCUMENT_FILE,
  FLOWDOC_COMMENTS_FILE,
  FLOWDOC_ANNOTATIONS_FILE,
  FLOWDOC_HISTORY_FILE,
]);

const MAX_PATH_BYTES = 255;

/**
 * Builds a FlowDoc ZIP archive in memory.
 *
 * Order of operations (the addendum's builder resolutions):
 *
 * 1. Validate the provided assets: safe relative paths, reserved JSON file
 *    names, unique ids and paths, and metadata (`sha256`, `byteSize`) that
 *    matches the provided bytes.
 * 2. For `archive`, re-validate the comments file against the provided asset
 *    ids (every image anchor must reference a provided asset) and collect the
 *    thread ids. For `content`, comments are forced to null.
 * 3. Validate the current document in export mode with the provided asset
 *    ids; `archive` passes the comment thread ids so orphan marks warn
 *    rather than fail, `content` additionally strips the marks.
 * 4. Pick the written assets: `content` writes exactly the referenced ones,
 *    `archive` writes every provided one.
 * 5. For `archive` with history, validate every version document in export
 *    mode with no asset ids (historical assets may be gone) and preserve
 *    `historyTruncated`.
 * 6. Cap the combined warnings at `limits.maxWarnings` (`PayloadTooLarge`),
 *    serialize each file (`JSON.stringify(value, null, 2) + '\n'`), checksum
 *    the exact bytes of every non-manifest file, and build the manifest.
 * 7. Sort the entries (`manifest.json` first, then the remaining paths
 *    byte-wise) and `await writeFlowdocZip`. Identical input therefore
 *    produces byte-identical archives: no timestamps, no randomness, and
 *    `writeFlowdocZip` pins entry metadata.
 *
 * The builder never reads the database or storage; degrading a comment whose
 * image asset is gone is the export service's job, not the builder's.
 */
export async function buildFlowdoc(
  input: BuildFlowdocInput,
): Promise<BuildFlowdocResult> {
  const profile = requireProfile(input.profile);
  const limits = input.limits;
  if (profile === 'content') {
    assertContentProfileAnnotationsAbsent(input.annotations);
  }

  // 1. Provided assets must be internally consistent before anything else.
  const providedAssets = validateProvidedAssets(input.assets);
  const assetIds = new Set(providedAssets.map((asset) => asset.entry.id));

  // 2. Annotations precede comments so every PDF anchor can be checked
  //    against its annotation's asset and page. Archive always writes both
  //    JSON files (possibly empty); content drops both entirely.
  let annotations: FlowdocAnnotationsFile | null = null;
  let comments: FlowdocCommentsFile | null = null;
  let threadIds: Set<string> | undefined;
  if (profile === 'archive') {
    const annotationAssets = new Map(
      providedAssets.map((asset) => [
        asset.entry.id,
        {mimeType: asset.entry.mimeType, pageCount: asset.pageCount},
      ]),
    );
    annotations = validateAnnotationsFile(
      input.annotations ?? {version: 1, annotations: []},
      {assets: annotationAssets, limits},
    );
    const rawComments =
      input.comments === null ? {threads: []} : input.comments;
    comments = validateCommentsFile(rawComments, {
      assetIds,
      annotations: annotationLookup(annotations),
      limits,
    });
    threadIds = new Set(comments.threads.map((thread) => thread.id));
  }

  // 3. Current document. For content, stripMarks removes every mark so the
  //    serialized document carries no markIds; threadIds stays undefined
  //    there because a stripped mark is not an orphan. For archive, marks
  //    whose thread ids are absent warn instead of failing the export.
  const documentResult = validateDocumentState(input.document, {
    mode: 'export',
    limits,
    assetIds,
    threadIds,
    stripMarks: profile === 'content',
  });
  const warnings = [...input.warnings, ...documentResult.warnings];

  // 4. Written assets. Every document-referenced asset was already asserted
  //    present by validation; content additionally drops provided assets the
  //    document does not reference.
  const writtenAssets =
    profile === 'content'
      ? providedAssets.filter((asset) =>
          documentResult.referencedAssetIds.has(asset.entry.id),
        )
      : providedAssets;
  if (writtenAssets.length > limits.maxAssets) {
    throw payloadTooLarge(
      `Export carries ${writtenAssets.length} assets, exceeding the limit ` +
        `of ${limits.maxAssets}`,
    );
  }

  // 5. History: only written for archive when a history value is supplied.
  //    Version documents are validated in export mode with no asset ids;
  //    their warnings join the manifest's (bounded below).
  let history: FlowdocHistoryFile | null = null;
  if (profile === 'archive' && input.history !== null) {
    if (input.history.versions.length > limits.maxHistoryVersions) {
      throw payloadTooLarge(
        `Export carries ${input.history.versions.length} history versions, ` +
          `exceeding the limit of ${limits.maxHistoryVersions}`,
      );
    }
    const versions = input.history.versions.map((version) =>
      validateHistoryVersion(version, limits, warnings),
    );
    history = Object.hasOwn(input.history, 'historyTruncated')
      ? {versions, historyTruncated: input.history.historyTruncated}
      : {versions};
  }

  // 6. Warnings are capped after every source has contributed: input order
  //    first, then builder-derived warnings; none are dropped silently.
  if (warnings.length > limits.maxWarnings) {
    throw payloadTooLarge(
      `Export produced too many warnings (${warnings.length}, limit ` +
        `${limits.maxWarnings})`,
    );
  }

  // Serialize the payload files. Assets are raw bytes; JSON files are
  // UTF-8, two-space indented, with a single trailing newline.
  const files = new Map<string, Buffer>();
  files.set(FLOWDOC_DOCUMENT_FILE, serializeJson(documentResult.document));
  if (comments !== null) {
    files.set(FLOWDOC_COMMENTS_FILE, serializeJson(comments));
  }
  if (annotations !== null) {
    const bytes = serializeJson(annotations);
    if (bytes.length > limits.maxCommentsBytes) {
      throw payloadTooLarge(
        `annotations.json is ${bytes.length} bytes, exceeding ${limits.maxCommentsBytes}`,
      );
    }
    files.set(FLOWDOC_ANNOTATIONS_FILE, bytes);
  }
  if (history !== null) {
    files.set(FLOWDOC_HISTORY_FILE, serializeJson(history));
  }
  for (const asset of writtenAssets) {
    files.set(asset.entry.path, asset.bytes);
  }

  // Checksums cover the exact bytes written for every non-manifest file,
  // inserted in byte-wise path order so the manifest is reproducible.
  const checksums: Record<string, string> = {};
  for (const path of [...files.keys()].sort(compareByteWise)) {
    checksums[path] = `sha256:${sha256Hex(files.get(path)!)}`;
  }

  const manifest = buildManifest({
    profile,
    source: input.source,
    lexicalVersion: input.lexicalVersion,
    document: documentResult.document,
    assets: writtenAssets
      .map((asset) => asset.entry)
      .sort((a, b) => compareByteWise(a.id, b.id)),
    commentsCount: comments === null ? 0 : comments.threads.length,
    annotationsCount: annotations === null ? 0 : annotations.annotations.length,
    historyVersions: history === null ? 0 : history.versions.length,
    historyIncluded: history !== null,
    checksums,
    warnings,
  });

  // 7. Deterministic entry order: manifest first, remaining paths byte-wise
  //    sorted (never localeCompare). writeFlowdocZip preserves this order.
  const entries: FlowdocZipEntry[] = [
    {path: FLOWDOC_MANIFEST_FILE, bytes: serializeJson(manifest)},
    ...[...files.entries()]
      .map(([path, bytes]) => ({path, bytes}))
      .sort((a, b) => compareByteWise(a.path, b.path)),
  ];
  const bytes = await writeFlowdocZip(entries, limits);
  return {bytes, manifest};
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

/**
 * Validates one history version's document in export mode with no asset
 * ids (a snapshot may reference assets the archive no longer carries) and
 * returns the version with the validated document. The input is never
 * mutated: `validateDocumentState` clones before validating.
 */
function validateHistoryVersion(
  version: FlowdocHistoryVersion,
  limits: FlowdocLimits,
  warnings: string[],
): FlowdocHistoryVersion {
  const result = validateDocumentState(version.document, {mode: 'export', limits});
  warnings.push(...result.warnings);
  return {...version, document: result.document};
}

/**
 * Checks the caller-provided asset list: safe relative paths, no reserved
 * JSON file names, unique ids and paths (after NFC normalization, mirroring
 * the ZIP writer), and `sha256`/`byteSize` metadata that matches the actual
 * bytes. Every violation is an `AssetIntegrityError`.
 */
function validateProvidedAssets(
  assets: BuildFlowdocInput['assets'],
): BuildFlowdocInput['assets'] {
  const seenIds = new Set<string>();
  const seenPaths = new Set<string>();
  for (const {entry, bytes} of assets) {
    assertSafeAssetPath(entry.path);
    if (RESERVED_ASSET_PATHS.has(entry.path)) {
      throw assetIntegrity(
        `asset path '${entry.path}' is reserved for the ${entry.path} file`,
      );
    }
    if (seenIds.has(entry.id)) {
      throw assetIntegrity(`duplicate asset id '${entry.id}'`);
    }
    seenIds.add(entry.id);
    const normalizedPath = entry.path.normalize('NFC');
    if (seenPaths.has(normalizedPath)) {
      throw assetIntegrity(`duplicate asset path '${entry.path}'`);
    }
    seenPaths.add(normalizedPath);
    const actualSha256 = sha256Hex(bytes);
    if (entry.sha256 !== actualSha256) {
      throw assetIntegrity(
        `asset '${entry.id}' declares sha256 '${entry.sha256}' but its bytes ` +
          `hash to '${actualSha256}'`,
      );
    }
    if (entry.byteSize !== bytes.length) {
      throw assetIntegrity(
        `asset '${entry.id}' declares byteSize ${entry.byteSize} but its ` +
          `bytes are ${bytes.length}`,
      );
    }
  }
  return assets;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function assetIntegrity(message: string): FlowdocError {
  return new FlowdocError(
    422,
    'AssetIntegrityError',
    `Invalid image asset: ${message}`,
  );
}

function payloadTooLarge(message: string): FlowdocError {
  return new FlowdocError(413, 'PayloadTooLarge', message);
}

function requireProfile(value: FlowdocProfile): FlowdocProfile {
  if (value !== 'content' && value !== 'archive') {
    throw new FlowdocError(
      422,
      'InvalidManifest',
      `Invalid manifest: profile must be 'content' or 'archive', got ${String(value)}`,
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function serializeJson(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** Byte-wise ordering (`a < b`), never `localeCompare`, per the addendum. */
function compareByteWise(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The ZIP entry path rules (see `zip.ts`), applied to asset entry paths. */
function assertSafeAssetPath(path: string): void {
  if (
    path === '' ||
    Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path)
  ) {
    throw assetIntegrity(`asset path '${path}' is not a safe relative path`);
  }
  // Check both the raw and the NFC-normalized form so normalization can
  // never smuggle a traversal pattern past the segment rules.
  for (const candidate of new Set([path, path.normalize('NFC')])) {
    for (const segment of candidate.split('/')) {
      if (segment === '' || segment === '.' || segment === '..') {
        throw assetIntegrity(
          `asset path '${path}' is not a safe relative path`,
        );
      }
    }
  }
}
