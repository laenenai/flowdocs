import {createHash, timingSafeEqual} from 'node:crypto';
import type {SerializedEditorState} from 'lexical';

import {processImage, processPdf} from '../assets.js';
import {env} from '../env.js';
import {annotationLookup, validateAnnotationsFile} from './annotations.js';
import {validateCommentsFile} from './comments.js';
import {stripCommentMarks, validateDocumentState} from './document.js';
import {FlowdocError} from './errors.js';
import {validateHistoryFile} from './history.js';
import type {FlowdocLimits} from './limits.js';
import {parseManifest} from './manifest.js';
import type {
  FlowdocAnnotationsFile,
  FlowdocCommentsFile,
  FlowdocHistoryFile,
  ParsedFlowdoc,
  ParsedFlowdocAsset,
} from './types.js';
import {
  FLOWDOC_ANNOTATIONS_FILE,
  FLOWDOC_COMMENTS_FILE,
  FLOWDOC_DOCUMENT_FILE,
  FLOWDOC_HISTORY_FILE,
  FLOWDOC_MANIFEST_FILE,
} from './types.js';
import {openFlowdocZip, type FlowdocZip} from './zip.js';

/**
 * The Lexical version this server pins (`lexical` in
 * `packages/server/package.json`). A manifest written by a newer Lexical
 * still imports; it only produces a warning.
 */
export const FLOWDOC_LEXICAL_VERSION = '0.54.0';

/**
 * Parses and validates an untrusted FlowDoc archive entirely in memory.
 *
 * Security order of operations (the CISO parser resolutions):
 *
 * 1. `openFlowdocZip` validates the whole central directory — entry count,
 *    names, duplicates, file types, encryption, compression methods, and
 *    declared sizes — without inflating anything.
 * 2. `manifest.json` is the only entry inflated before the allowed file set
 *    is known. It is parsed, the allowed set is derived from it (the
 *    manifest, `document.json`, the included `comments.json`/`history.json`,
 *    and every manifest asset path), and any other central-directory entry
 *    is rejected with `UnexpectedEntry` before anything else is read.
 * 3. Every required entry must be present (`MissingEntry`), and the
 *    manifest's checksum keys must cover exactly the non-manifest entries —
 *    no missing and no extra keys.
 * 4. Each remaining allowed entry is read sequentially (`FlowdocZip.read`
 *    is not concurrency-safe), size-checked against its section limit, and
 *    checksummed over the exact inflated bytes with a constant-time compare.
 * 5. The JSON files are decoded with a fatal UTF-8 decoder and validated:
 *    comments first (the document needs their thread ids), then the
 *    document in import mode against the manifest's asset ids and those
 *    thread ids, then history with every warning forwarded. The `content`
 *    profile has no threads: its marks are stripped first, with one
 *    warning when any were present.
 * 6. Only after all structural and checksum validation passes are the
 *    assets processed: byte size and SHA-256 verified against the
 *    manifest entry, re-encoded through `processImage`, the detected MIME
 *    type required to match the declared one, and the cumulative processed
 *    pixel count capped.
 *
 * The archive is always closed, including on manifest, JSON, and checksum
 * failures. The parser touches no database, storage, filesystem, or
 * network, and never mutates the input buffer.
 */
export async function parseFlowdoc(
  bytes: Buffer,
  limits: FlowdocLimits,
): Promise<ParsedFlowdoc> {
  const zip = await openFlowdocZip(bytes, limits);
  try {
    return await parseOpenArchive(zip, limits);
  } finally {
    await zip.close();
  }
}

async function parseOpenArchive(
  zip: FlowdocZip,
  limits: FlowdocLimits,
): Promise<ParsedFlowdoc> {
  // 1. The manifest is the only entry inflated before the allowed set is
  //    known; everything else is refused until the set says it may exist.
  const manifest = parseManifest(await zip.read(FLOWDOC_MANIFEST_FILE), limits);

  // 2. The allowed set: the manifest itself, the required document, the
  //    comments/history files the manifest includes, and every asset path.
  const allowed = new Set<string>([
    FLOWDOC_MANIFEST_FILE,
    FLOWDOC_DOCUMENT_FILE,
  ]);
  if (manifest.comments.included) {
    allowed.add(FLOWDOC_COMMENTS_FILE);
  }
  if (manifest.annotations.included) {
    allowed.add(FLOWDOC_ANNOTATIONS_FILE);
  }
  if (manifest.history.included) {
    allowed.add(FLOWDOC_HISTORY_FILE);
  }
  const seenAssetIds = new Set<string>();
  const seenAssetPaths = new Set<string>();
  for (const asset of manifest.assets) {
    // parseManifest already rejects duplicate ids; this is the defensive
    // backstop the addendum asks for, covering paths too.
    const normalizedPath = asset.path.normalize('NFC');
    if (seenAssetIds.has(asset.id) || seenAssetPaths.has(normalizedPath)) {
      throw assetIntegrity(`duplicate asset id or path '${asset.id}'`);
    }
    seenAssetIds.add(asset.id);
    seenAssetPaths.add(normalizedPath);
    allowed.add(asset.path);
  }

  // 3. Undeclared entries are refused before any other entry is read, then
  //    every required entry must be present.
  for (const path of zip.paths) {
    if (!allowed.has(path)) {
      throw new FlowdocError(
        400,
        'UnexpectedEntry',
        `ZIP contains unexpected entry '${path}'`,
      );
    }
  }
  for (const path of allowed) {
    if (!zip.has(path)) {
      throw new FlowdocError(
        400,
        'MissingEntry',
        `ZIP does not contain required entry '${path}'`,
      );
    }
  }

  // 4. The checksum map must cover exactly the non-manifest entries.
  const covered = new Set(allowed);
  covered.delete(FLOWDOC_MANIFEST_FILE);
  for (const key of Object.keys(manifest.checksums)) {
    if (!covered.has(key)) {
      throw invalidManifest(
        `checksums declare '${key}', which is not an entry in the archive`,
      );
    }
  }
  for (const path of covered) {
    if (!Object.hasOwn(manifest.checksums, path)) {
      throw invalidManifest(`checksums are missing an entry for '${path}'`);
    }
  }

  // 5. Read, size-check, and checksum every remaining allowed file, one at
  //    a time: FlowdocZip.read is not concurrency-safe.
  const readOrder = [
    FLOWDOC_DOCUMENT_FILE,
    ...(manifest.comments.included ? [FLOWDOC_COMMENTS_FILE] : []),
    ...(manifest.annotations.included ? [FLOWDOC_ANNOTATIONS_FILE] : []),
    ...(manifest.history.included ? [FLOWDOC_HISTORY_FILE] : []),
    ...manifest.assets.map((asset) => asset.path),
  ];
  const files = new Map<string, Buffer>();
  for (const path of readOrder) {
    const entryBytes = await zip.read(path);
    const cap = jsonByteCap(path, limits);
    if (cap !== undefined && entryBytes.length > cap) {
      throw payloadTooLarge(
        `${path} inflates to ${entryBytes.length} bytes, exceeding the ` +
          `maximum of ${cap} bytes`,
      );
    }
    verifyChecksum(path, entryBytes, manifest.checksums[path]);
    files.set(path, entryBytes);
  }

  // 6. Decode the JSON files. A decode or parse failure becomes the
  //    section's own error code, never a raw SyntaxError.
  const documentRaw = decodeJson(
    files.get(FLOWDOC_DOCUMENT_FILE)!,
    (message) => invalidDocument(`${FLOWDOC_DOCUMENT_FILE} ${message}`),
  );
  const commentsRaw = manifest.comments.included
    ? decodeJson(
        files.get(FLOWDOC_COMMENTS_FILE)!,
        (message) => invalidComments(`${FLOWDOC_COMMENTS_FILE} ${message}`),
      )
    : null;
  const annotationsRaw = manifest.annotations.included
    ? decodeJson(
        files.get(FLOWDOC_ANNOTATIONS_FILE)!,
        (message) => invalidAnnotations(`${FLOWDOC_ANNOTATIONS_FILE} ${message}`),
      )
    : null;
  const historyRaw = manifest.history.included
    ? decodeJson(
        files.get(FLOWDOC_HISTORY_FILE)!,
        (message) => invalidHistory(`${FLOWDOC_HISTORY_FILE} ${message}`),
      )
    : null;

  // 7. Warnings start from the manifest's own list (which already carries
  //    unknown-optional-feature notices) and stay capped in the aggregate.
  const warnings: string[] = [];
  const appendWarning = (warning: string): void => {
    warnings.push(warning);
    if (warnings.length > limits.maxWarnings) {
      throw payloadTooLarge(
        `Import produced too many warnings (${warnings.length}, limit ` +
          `${limits.maxWarnings})`,
      );
    }
  };
  for (const warning of manifest.warnings) {
    appendWarning(warning);
  }
  if (isNewerLexicalVersion(manifest.lexicalVersion)) {
    appendWarning(
      `manifest lexicalVersion ${manifest.lexicalVersion} is newer than ` +
        `this reader's ${FLOWDOC_LEXICAL_VERSION}`,
    );
  }

  // 8. Assets are verified and processed before annotation page bounds are
  //    checked; PDF parsing supplies the authoritative page count.
  const assets = new Map<string, ParsedFlowdocAsset>();
  let totalPixels = 0;
  for (const entry of manifest.assets) {
    const assetBytes = files.get(entry.path)!;
    if (assetBytes.length !== entry.byteSize) {
      throw assetIntegrity(
        `asset '${entry.id}' declares byteSize ${entry.byteSize} but its ` +
          `bytes are ${assetBytes.length}`,
      );
    }
    const digest = sha256Hex(assetBytes);
    if (!constantTimeEqual(digest, entry.sha256)) {
      throw assetIntegrity(
        `asset '${entry.id}' declares sha256 '${entry.sha256}' but its ` +
          `bytes hash to '${digest}'`,
      );
    }
    let processed: ParsedFlowdocAsset['processed'];
    if (entry.mimeType === 'application/pdf') {
      try {
        processed = await processPdf(assetBytes);
      } catch {
        throw assetIntegrity(`PDF asset '${entry.id}' is malformed or unsupported`);
      }
    } else {
      processed = await processImage(assetBytes, {
        maxBytes: env.ASSET_MAX_BYTES,
        maxPixels: env.ASSET_MAX_PIXELS,
      });
      if (processed.mimeType !== entry.mimeType) {
        throw assetIntegrity(
          `asset '${entry.id}' declares mimeType '${entry.mimeType}' but ` +
            `its bytes are '${processed.mimeType}'`,
        );
      }
      totalPixels += processed.width * processed.height;
      if (totalPixels > limits.maxTotalPixels) {
        throw payloadTooLarge(
          `Processed assets cover ${totalPixels} pixels, exceeding the ` +
            `budget of ${limits.maxTotalPixels}`,
        );
      }
    }
    assets.set(entry.id, {entry, bytes: assetBytes, processed});
  }

  // 9. Annotations precede comments so PDF anchors cannot point outside
  //    annotations.json or disagree with an annotation's asset/page.
  const annotationAssets = new Map(
    manifest.assets.map((entry) => {
      const processed = assets.get(entry.id)!.processed;
      return [
        entry.id,
        {
          mimeType: entry.mimeType,
          pageCount: 'mimeType' in processed ? null : processed.pageCount,
        },
      ];
    }),
  );
  let annotations: FlowdocAnnotationsFile | null = null;
  if (annotationsRaw !== null) {
    annotations = validateAnnotationsFile(annotationsRaw, {
      assets: annotationAssets,
      limits,
    });
    if (manifest.annotations.count !== annotations.annotations.length) {
      throw invalidManifest(
        `annotations.count is ${manifest.annotations.count}, but annotations.json ` +
          `contains ${annotations.annotations.length} annotations`,
      );
    }
  }
  const assetIds = new Set(manifest.assets.map((asset) => asset.id));
  let comments: FlowdocCommentsFile | null = null;
  const threadIds = new Set<string>();
  if (commentsRaw !== null) {
    comments = validateCommentsFile(commentsRaw, {
      assetIds,
      annotations: annotationLookup(annotations),
      limits,
    });
    for (const thread of comments.threads) {
      threadIds.add(thread.id);
    }
  }

  // 9. The document, in import mode, against the manifest's assets and the
  //    comment threads. The content profile has no threads: its marks are
  //    stripped first, with a single warning when any were present.
  let documentState: unknown = documentRaw;
  if (manifest.profile === 'content') {
    const stripped = stripCommentMarks(documentRaw as SerializedEditorState);
    if (stripped.stripped > 0) {
      appendWarning('comment marks stripped for the content profile');
    }
    documentState = stripped.document;
  }
  const documentResult = validateDocumentState(documentState, {
    mode: 'import',
    limits,
    assetIds,
    threadIds: comments === null ? undefined : threadIds,
  });
  for (const warning of documentResult.warnings) {
    appendWarning(warning);
  }

  // 10. History, with every validation warning forwarded and capped.
  let history: FlowdocHistoryFile | null = null;
  if (historyRaw !== null) {
    history = validateHistoryFile(historyRaw, {limits, onWarning: appendWarning});
  }

  return {
    manifest,
    document: documentResult.document,
    assets,
    comments,
    annotations,
    history,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The per-section inflated size cap, or `undefined` for asset entries. */
function jsonByteCap(path: string, limits: FlowdocLimits): number | undefined {
  if (path === FLOWDOC_DOCUMENT_FILE) {
    return limits.maxDocumentBytes;
  }
  if (path === FLOWDOC_COMMENTS_FILE || path === FLOWDOC_ANNOTATIONS_FILE) {
    return limits.maxCommentsBytes;
  }
  if (path === FLOWDOC_HISTORY_FILE) {
    return limits.maxHistoryBytes;
  }
  return undefined;
}

/** Fatal UTF-8 decoding plus JSON parsing, wrapped in the section error. */
function decodeJson(
  bytes: Buffer,
  fail: (message: string) => FlowdocError,
): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw fail('is not valid UTF-8');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw fail('is not valid JSON');
  }
}

/** SHA-256 comparison over the exact inflated bytes, in constant time. */
function verifyChecksum(path: string, bytes: Buffer, expected: string): void {
  const actual = `sha256:${sha256Hex(bytes)}`;
  if (!constantTimeEqual(actual, expected)) {
    throw new FlowdocError(
      422,
      'ChecksumMismatch',
      `Checksum mismatch for '${path}': the manifest declares ` +
        `${expected}, but the entry hashes to ${actual}`,
    );
  }
}

/** Constant-time comparison of two digest strings. */
function constantTimeEqual(actual: string, expected: string): boolean {
  const left = Buffer.from(actual, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]*)?$/;

/**
 * Major/minor/patch comparison against the pinned Lexical version. A
 * version that does not parse as semver never compares as newer (and is
 * never a reason to reject).
 */
function isNewerLexicalVersion(version: string): boolean {
  const own = SEMVER_RE.exec(FLOWDOC_LEXICAL_VERSION);
  const theirs = SEMVER_RE.exec(version);
  if (own === null || theirs === null) {
    return false;
  }
  for (let index = 1; index <= 3; index += 1) {
    const candidate = Number(theirs[index]);
    const pinned = Number(own[index]);
    if (candidate !== pinned) {
      return candidate > pinned;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function invalidManifest(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidManifest', `Invalid manifest: ${message}`);
}

function invalidDocument(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidDocument', `Invalid document: ${message}`);
}

function invalidComments(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidComments', `Invalid comments file: ${message}`);
}

function invalidAnnotations(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidAnnotations', `Invalid annotations file: ${message}`);
}

function invalidHistory(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidHistory', `Invalid history file: ${message}`);
}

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
