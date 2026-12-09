import type {SerializedEditorState} from 'lexical';

import type {AssetMimeType} from '../assets-types.js';
import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import {
  FLOWDOC_ANNOTATIONS_FILE,
  FLOWDOC_ASSETS_DIR,
  FLOWDOC_COMMENTS_FILE,
  FLOWDOC_FORMAT,
  FLOWDOC_FORMAT_VERSION,
  FLOWDOC_HISTORY_FILE,
  FLOWDOC_MANIFEST_FILE,
} from './types.js';
import type {
  FlowdocActor,
  FlowdocAnnotationsInfo,
  FlowdocAssetEntry,
  FlowdocCommentsInfo,
  FlowdocFeatureName,
  FlowdocFeatures,
  FlowdocHistoryInfo,
  FlowdocManifest,
  FlowdocNodeType,
  FlowdocProfile,
  FlowdocSource,
} from './types.js';

/**
 * Everything the export flow knows when it assembles a manifest. The
 * derived fields (`nodeTypes`, `features`, `requiredFeatures`,
 * `comments`/`history` info) are computed; the rest are validated and
 * copied. Truncating history is recorded as a `warnings` string only —
 * `historyTruncated` belongs to `history.json`, never the manifest.
 */
export type BuildManifestInput = {
  profile: FlowdocProfile;
  source: FlowdocSource;
  lexicalVersion: string;
  document: SerializedEditorState;
  assets: FlowdocAssetEntry[];
  commentsCount: number;
  annotationsCount?: number;
  historyVersions: number;
  historyIncluded: boolean;
  checksums: Record<string, string>;
  warnings: string[];
};

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/u;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHECKSUM_VALUE_RE = /^sha256:[0-9a-f]{64}$/;
const ASSET_SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const X_EXTENSION_PREFIX = 'x-';

const MAX_TITLE_CHARS = 200;
const MAX_BUCKET_CHARS = 63;
const MAX_KEY_BYTES = 1024;
const MAX_ACTOR_ID_CHARS = 200;
const MAX_ACTOR_NAME_CHARS = 80;
const MAX_ACTOR_COLOR_CHARS = 32;
const MAX_WARNING_CHARS = 500;
const MAX_LEXICAL_VERSION_CHARS = 64;
const MAX_NODE_TYPE_CHARS = 256;
const MAX_PATH_BYTES = 255;

const ASSET_MIME_EXTENSIONS: Record<AssetMimeType, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
};

const KNOWN_FEATURES: readonly FlowdocFeatureName[] = [
  'images',
  'pdfs',
  'hostAnchors',
  'blockIds',
  'comments',
  'pdfAnnotations',
  'history',
  'sealedBlocks',
];

/**
 * Features a v1 importer can honor when they appear in `requiredFeatures`.
 * `sealedBlocks` is a declared-but-unsupported placeholder: a manifest that
 * requires it must fail import with `UnsupportedFeature`.
 */
const SUPPORTED_REQUIRED_FEATURES: ReadonlySet<string> = new Set([
  'images',
  'pdfs',
  'hostAnchors',
  'blockIds',
  'comments',
  'pdfAnnotations',
  'history',
]);

const REQUIRED_MANIFEST_KEYS: readonly string[] = [
  'format',
  'formatVersion',
  'profile',
  'source',
  'lexicalVersion',
  'nodeTypes',
  'features',
  'requiredFeatures',
  'assets',
  'comments',
  'annotations',
  'history',
  'checksumAlgorithm',
  'checksums',
  'warnings',
];

const REQUIRED_KEY_SET: ReadonlySet<string> = new Set(REQUIRED_MANIFEST_KEYS);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function invalidManifest(message: string): FlowdocError {
  return new FlowdocError(422, 'InvalidManifest', `Invalid manifest: ${message}`);
}

function invalidProfileOption(message: string): FlowdocError {
  return new FlowdocError(
    400,
    'InvalidProfileOption',
    `Invalid profile option: ${message}`,
  );
}

function unsupportedFormatVersion(version: unknown): FlowdocError {
  return new FlowdocError(
    422,
    'UnsupportedFormatVersion',
    `Unsupported FlowDoc formatVersion ${describeValue(version)}; this ` +
      `reader accepts ${FLOWDOC_FORMAT_VERSION}`,
  );
}

function unsupportedFeature(name: string): FlowdocError {
  return new FlowdocError(
    422,
    'UnsupportedFeature',
    `Unsupported feature '${name}' in requiredFeatures; this reader ` +
      `supports images, pdfs, hostAnchors, blockIds, comments, pdfAnnotations, and history`,
  );
}

function describeValue(value: unknown): string {
  return typeof value === 'string' ? `'${value}'` : String(value);
}

// ---------------------------------------------------------------------------
// buildManifest
// ---------------------------------------------------------------------------

/**
 * Assembles a `FlowdocManifest` from export-time inputs.
 *
 * `nodeTypes` is derived by walking the document (maximum version per
 * type); `features` from the profile, the asset list, and the same walk;
 * `requiredFeatures` from every true feature. Comments and history info
 * follow the spec's profile rules, and the `content` profile is rejected
 * when it would carry comments or history. Inputs that are already typed
 * are still validated so a bad export flow fails loudly instead of
 * producing a manifest no reader (including ours) accepts.
 */
export function buildManifest(input: BuildManifestInput): FlowdocManifest {
  const profile = requireProfile(input.profile);
  const annotationsCount = input.annotationsCount ?? 0;
  if (profile === 'content') {
    if (annotationsCount !== 0) {
      throw invalidProfileOption(
        'the content profile cannot include annotations ' +
          '(annotationsCount must be 0)',
      );
    }
    if (input.commentsCount !== 0) {
      throw invalidProfileOption(
        'the content profile cannot include comments ' +
          '(commentsCount must be 0)',
      );
    }
    if (input.historyIncluded) {
      throw invalidProfileOption(
        'the content profile cannot include history',
      );
    }
  }
  if (typeof input.historyIncluded !== 'boolean') {
    throw invalidManifest('historyIncluded must be a boolean');
  }
  if (!input.historyIncluded && input.historyVersions !== 0) {
    throw invalidProfileOption(
      'historyVersions must be 0 when history is not included',
    );
  }
  if (!isNonNegativeInteger(input.commentsCount)) {
    throw invalidManifest('commentsCount must be a non-negative integer');
  }
  if (!isNonNegativeInteger(annotationsCount)) {
    throw invalidManifest('annotationsCount must be a non-negative integer');
  }
  if (!isNonNegativeInteger(input.historyVersions)) {
    throw invalidManifest('historyVersions must be a non-negative integer');
  }

  const source = validateSource(input.source);
  const lexicalVersion = requireBoundedString(
    input.lexicalVersion,
    'lexicalVersion',
    MAX_LEXICAL_VERSION_CHARS,
  );
  const checksums = validateChecksums(input.checksums);
  const warnings = input.warnings.map((warning, index) =>
    requireWarning(warning, index),
  );
  const assets = input.assets.map((asset, index) => validateAssetEntry(asset, index));

  const walk = walkDocument(input.document);
  const features: FlowdocFeatures = {
    images: assets.some((asset) => asset.mimeType !== 'application/pdf'),
    pdfs: assets.some((asset) => asset.mimeType === 'application/pdf'),
    hostAnchors: walk.hostAnchors,
    blockIds: walk.blockIds,
    comments: profile === 'archive',
    pdfAnnotations: annotationsCount > 0,
    history: input.historyIncluded,
    sealedBlocks: walk.sealedBlocks,
  };
  const requiredFeatures = KNOWN_FEATURES.filter((name) => features[name]);

  const includeComments = profile === 'archive';
  const includeHistory = input.historyIncluded;
  const comments: FlowdocCommentsInfo = {
    included: includeComments,
    file: includeComments ? FLOWDOC_COMMENTS_FILE : null,
    count: input.commentsCount,
  };
  const annotations: FlowdocAnnotationsInfo = {
    included: includeComments,
    file: includeComments ? FLOWDOC_ANNOTATIONS_FILE : null,
    count: annotationsCount,
  };
  const history: FlowdocHistoryInfo = includeHistory
    ? {included: true, file: FLOWDOC_HISTORY_FILE, versions: input.historyVersions}
    : {included: false, file: null, versions: 0};

  return {
    format: FLOWDOC_FORMAT,
    formatVersion: FLOWDOC_FORMAT_VERSION,
    profile,
    source,
    lexicalVersion,
    nodeTypes: walk.nodeTypes,
    features,
    requiredFeatures,
    assets,
    comments,
    annotations,
    history,
    checksumAlgorithm: 'sha256',
    checksums,
    warnings,
  };
}

type DocumentWalk = {
  nodeTypes: FlowdocNodeType[];
  blockIds: boolean;
  hostAnchors: boolean;
  sealedBlocks: boolean;
};

/**
 * Walks a serialized editor state and collects the node types present
 * (keeping the maximum version per type), whether any node carries a
 * `blockId` in its `$` state, and whether host-anchor or sealed-block
 * nodes appear. Nodes without a positive integer version are skipped;
 * the document itself is validated elsewhere. The `visited` set keeps
 * a malformed (cyclic) internal state from hanging the walk.
 */
function walkDocument(document: SerializedEditorState): DocumentWalk {
  const maxVersions = new Map<string, number>();
  const visited = new Set<unknown>();
  let blockIds = false;
  let hostAnchors = false;
  let sealedBlocks = false;

  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || visited.has(node)) {
      return;
    }
    visited.add(node);
    const record = node as Record<string, unknown>;
    if (typeof record.type === 'string') {
      if (isPositiveInteger(record.version)) {
        const previous = maxVersions.get(record.type);
        if (previous === undefined || record.version > previous) {
          maxVersions.set(record.type, record.version);
        }
      }
      if (record.type === 'host-anchor') {
        hostAnchors = true;
      }
      if (record.type === 'sealed-block') {
        sealedBlocks = true;
      }
    }
    // '$' is Lexical's serialized node-state record (NODE_STATE_KEY).
    if (isObject(record.$) && Object.hasOwn(record.$, 'blockId')) {
      blockIds = true;
    }
    if (Array.isArray(record.children)) {
      for (const child of record.children) {
        visit(child);
      }
    }
  };

  visit(document.root);
  return {
    nodeTypes: [...maxVersions].map(([type, version]) => ({type, version})),
    blockIds,
    hostAnchors,
    sealedBlocks,
  };
}

// ---------------------------------------------------------------------------
// parseManifest
// ---------------------------------------------------------------------------

/**
 * Parses and validates raw `manifest.json` bytes from an untrusted
 * upload.
 *
 * Rejects non-objects, missing or unknown top-level keys (only `x-`
 * extension keys are ignored), wrong literals, non-array
 * `nodeTypes`/`assets`/`requiredFeatures`/`warnings`, checksum values
 * that are not `sha256:<64 lowercase hex>`, checksum keys that are not
 * safe relative paths (including `manifest.json` itself), manifests over
 * `maxManifestBytes`, control characters and over-length strings in the
 * source and warnings, and profiles that contradict their comments or
 * history declarations. Unknown optional `features` keys are preserved
 * and reported as warnings; unknown or unsupported `requiredFeatures`
 * fail with `UnsupportedFeature`.
 */
export function parseManifest(
  bytes: Buffer,
  limits: FlowdocLimits,
): FlowdocManifest {
  if (bytes.length > limits.maxManifestBytes) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `Manifest exceeds the maximum size of ${limits.maxManifestBytes} bytes`,
    );
  }
  const raw = parseManifestJson(bytes);
  if (!isObject(raw)) {
    throw invalidManifest('manifest must be a JSON object');
  }

  for (const key of REQUIRED_MANIFEST_KEYS) {
    if (!Object.hasOwn(raw, key)) {
      // v1 archives written before PDF annotations have no declaration.
      if (key === 'annotations') continue;
      throw invalidManifest(`missing required key '${key}'`);
    }
  }
  for (const key of Object.keys(raw)) {
    if (!REQUIRED_KEY_SET.has(key) && !key.startsWith(X_EXTENSION_PREFIX)) {
      throw invalidManifest(
        `unknown key '${key}' (unknown keys must use the '${X_EXTENSION_PREFIX}' ` +
          `extension namespace)`,
      );
    }
  }

  if (raw.format !== FLOWDOC_FORMAT) {
    throw invalidManifest(
      `format must be '${FLOWDOC_FORMAT}', got ${describeValue(raw.format)}`,
    );
  }
  if (raw.formatVersion !== FLOWDOC_FORMAT_VERSION) {
    throw unsupportedFormatVersion(raw.formatVersion);
  }
  const profile = requireProfile(raw.profile);
  const source = validateSource(raw.source);
  const lexicalVersion = requireBoundedString(
    raw.lexicalVersion,
    'lexicalVersion',
    MAX_LEXICAL_VERSION_CHARS,
  );
  const nodeTypes = validateNodeTypes(raw.nodeTypes);
  const {features, warnings: featureWarnings} = validateFeatures(raw.features);
  const requiredFeatures = validateRequiredFeatures(
    raw.requiredFeatures,
    features,
  );
  const assets = validateAssets(raw.assets, limits);
  const comments = validateCommentsInfo(raw.comments, profile);
  const annotations = Object.hasOwn(raw, 'annotations')
    ? validateAnnotationsInfo(raw.annotations, profile)
    : {included: false, file: null, count: 0} satisfies FlowdocAnnotationsInfo;
  const history = validateHistoryInfo(raw.history, profile);
  if (features.comments !== comments.included) {
    throw invalidManifest(
      `features.comments must match comments.included ` +
        `(${features.comments} vs ${comments.included})`,
    );
  }
  if (features.history !== history.included) {
    throw invalidManifest(
      `features.history must match history.included ` +
        `(${features.history} vs ${history.included})`,
    );
  }
  const hasPdfs = assets.some((asset) => asset.mimeType === 'application/pdf');
  if (features.pdfs !== hasPdfs) {
    throw invalidManifest(
      `features.pdfs must match the presence of PDF assets (${features.pdfs} vs ${hasPdfs})`,
    );
  }
  if (features.pdfAnnotations !== (annotations.count > 0)) {
    throw invalidManifest(
      'features.pdfAnnotations must match whether annotations.count is non-zero',
    );
  }
  if (raw.checksumAlgorithm !== 'sha256') {
    throw invalidManifest(
      `checksumAlgorithm must be 'sha256', got ${describeValue(raw.checksumAlgorithm)}`,
    );
  }
  const checksums = validateChecksums(raw.checksums);
  const warnings = [...validateWarnings(raw.warnings), ...featureWarnings];
  if (warnings.length > limits.maxWarnings) {
    throw invalidManifest(
      `too many warnings (${warnings.length}, limit ${limits.maxWarnings})`,
    );
  }

  return {
    format: FLOWDOC_FORMAT,
    formatVersion: FLOWDOC_FORMAT_VERSION,
    profile,
    source,
    lexicalVersion,
    nodeTypes,
    features,
    requiredFeatures,
    assets,
    comments,
    annotations,
    history,
    checksumAlgorithm: 'sha256',
    checksums,
    warnings,
  };
}

function parseManifestJson(bytes: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
  } catch {
    throw invalidManifest('manifest is not valid UTF-8');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidManifest('manifest is not valid JSON');
  }
}

// ---------------------------------------------------------------------------
// Shared field validators (used by both build and parse)
// ---------------------------------------------------------------------------

function requireProfile(value: unknown): FlowdocProfile {
  if (value !== 'content' && value !== 'archive') {
    throw invalidManifest(
      `profile must be 'content' or 'archive', got ${describeValue(value)}`,
    );
  }
  return value;
}

function validateSource(value: unknown): FlowdocSource {
  if (!isObject(value)) {
    throw invalidManifest('source must be an object');
  }
  return {
    documentId: requireUuid(value.documentId, 'source.documentId'),
    bucket: requireBoundedString(value.bucket, 'source.bucket', MAX_BUCKET_CHARS),
    key: requireKey(value.key, 'source.key'),
    title: requireBoundedString(value.title, 'source.title', MAX_TITLE_CHARS),
    createdAt: requireTimestamp(value.createdAt, 'source.createdAt'),
    updatedAt: requireTimestamp(value.updatedAt, 'source.updatedAt'),
    exportedAt: requireTimestamp(value.exportedAt, 'source.exportedAt'),
    revision: requireRevision(value.revision),
    revisionSource: requireRevisionSource(value.revisionSource),
    exportedBy: validateActor(value.exportedBy, 'source.exportedBy'),
  };
}

function requireRevision(value: unknown): number | null {
  if (value === null) {
    return null;
  }
  if (!isPositiveInteger(value)) {
    throw invalidManifest('source.revision must be a positive integer or null');
  }
  return value;
}

function requireRevisionSource(value: unknown): 'history' | 'stored' {
  if (value !== 'history' && value !== 'stored') {
    throw invalidManifest(
      `source.revisionSource must be 'history' or 'stored', got ${describeValue(value)}`,
    );
  }
  return value;
}

function validateActor(value: unknown, field: string): FlowdocActor {
  if (!isObject(value)) {
    throw invalidManifest(`${field} must be an object`);
  }
  const actor: FlowdocActor = {
    id: requireBoundedString(value.id, `${field}.id`, MAX_ACTOR_ID_CHARS),
    name: requireBoundedString(value.name, `${field}.name`, MAX_ACTOR_NAME_CHARS),
  };
  if (value.color !== undefined) {
    actor.color = requireBoundedString(
      value.color,
      `${field}.color`,
      MAX_ACTOR_COLOR_CHARS,
    );
  }
  return actor;
}

function validateNodeTypes(value: unknown): FlowdocNodeType[] {
  if (!Array.isArray(value)) {
    throw invalidManifest('nodeTypes must be an array');
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    if (!isObject(entry)) {
      throw invalidManifest(`nodeTypes[${index}] must be an object`);
    }
    const type = requireBoundedString(
      entry.type,
      `nodeTypes[${index}].type`,
      MAX_NODE_TYPE_CHARS,
    );
    const version = requirePositiveInteger(
      entry.version,
      `nodeTypes[${index}].version`,
    );
    if (seen.has(type)) {
      throw invalidManifest(`duplicate node type '${type}'`);
    }
    seen.add(type);
    return {type, version};
  });
}

function validateFeatures(value: unknown): {
  features: FlowdocFeatures;
  warnings: string[];
} {
  if (!isObject(value)) {
    throw invalidManifest('features must be an object');
  }
  const known = new Set<string>(KNOWN_FEATURES);
  const features = {} as FlowdocFeatures;
  for (const name of KNOWN_FEATURES) {
    if ((name === 'pdfs' || name === 'pdfAnnotations') && value[name] === undefined) {
      features[name] = false;
    } else {
      features[name] = requireBoolean(value[name], `features.${name}`);
    }
  }
  const warnings: string[] = [];
  for (const [name, entry] of Object.entries(value)) {
    if (known.has(name)) {
      continue;
    }
    features[name] = requireBoolean(entry, `features.${name}`);
    warnings.push(`unknown optional feature ${name}`);
  }
  return {features, warnings};
}

function validateRequiredFeatures(
  value: unknown,
  features: FlowdocFeatures,
): FlowdocFeatureName[] {
  if (!Array.isArray(value)) {
    throw invalidManifest('requiredFeatures must be an array');
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw invalidManifest(`requiredFeatures[${index}] must be a string`);
    }
    if (!SUPPORTED_REQUIRED_FEATURES.has(entry)) {
      throw unsupportedFeature(entry);
    }
    if (!features[entry]) {
      throw invalidManifest(
        `required feature '${entry}' is not enabled in features`,
      );
    }
    return entry as FlowdocFeatureName;
  });
}

function validateAssets(
  value: unknown,
  limits: FlowdocLimits,
): FlowdocAssetEntry[] {
  if (!Array.isArray(value)) {
    throw invalidManifest('assets must be an array');
  }
  if (value.length > limits.maxAssets) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `Manifest declares more assets (${value.length}) than the limit ` +
        `allows (${limits.maxAssets})`,
    );
  }
  const seenIds = new Set<string>();
  return value.map((entry, index) => {
    const asset = validateAssetEntry(entry, index);
    if (seenIds.has(asset.id)) {
      throw invalidManifest(`duplicate asset id '${asset.id}'`);
    }
    seenIds.add(asset.id);
    return asset;
  });
}

function validateAssetEntry(value: unknown, index: number): FlowdocAssetEntry {
  if (!isObject(value)) {
    throw invalidManifest(`assets[${index}] must be an object`);
  }
  const id = requireUuid(value.id, `assets[${index}].id`);
  const mimeType = requireAssetMimeType(value.mimeType, `assets[${index}].mimeType`);
  const expectedPath = `${FLOWDOC_ASSETS_DIR}/${id}${ASSET_MIME_EXTENSIONS[mimeType]}`;
  if (value.path !== expectedPath) {
    throw invalidManifest(
      `asset path '${String(value.path)}' does not match asset id '${id}' ` +
        `and MIME type '${mimeType}' (expected '${expectedPath}')`,
    );
  }
  return {
    id,
    path: expectedPath,
    mimeType,
    byteSize: requirePositiveInteger(value.byteSize, `assets[${index}].byteSize`),
    width: requirePositiveInteger(value.width, `assets[${index}].width`),
    height: requirePositiveInteger(value.height, `assets[${index}].height`),
    sha256: requireAssetSha256(value.sha256, `assets[${index}].sha256`),
  };
}

function requireAssetMimeType(value: unknown, field: string): AssetMimeType {
  if (typeof value !== 'string' || !(value in ASSET_MIME_EXTENSIONS)) {
    throw invalidManifest(
      `${field} must be one of ${Object.keys(ASSET_MIME_EXTENSIONS).join(', ')}`,
    );
  }
  return value as AssetMimeType;
}

function requireAssetSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !ASSET_SHA256_RE.test(value)) {
    throw invalidManifest(`${field} must be 64 lowercase hex characters`);
  }
  return value;
}

function validateCommentsInfo(
  value: unknown,
  profile: FlowdocProfile,
): FlowdocCommentsInfo {
  if (!isObject(value)) {
    throw invalidManifest('comments must be an object');
  }
  const included = requireBoolean(value.included, 'comments.included');
  const count = requireNonNegativeInteger(value.count, 'comments.count');
  const file = requireInfoFile(value.file, 'comments.file', FLOWDOC_COMMENTS_FILE, included);
  if (profile === 'archive') {
    if (!included) {
      throw invalidManifest(
        "the archive profile must set comments.included to true and " +
          `comments.file to '${FLOWDOC_COMMENTS_FILE}'`,
      );
    }
  } else if (included) {
    throw invalidManifest(
      'the content profile must set comments.included to false and ' +
        'comments.file to null',
    );
  }
  if (!included && count !== 0) {
    throw invalidManifest(
      'comments.count must be 0 when comments are not included',
    );
  }
  return {included, file, count};
}

function validateAnnotationsInfo(
  value: unknown,
  profile: FlowdocProfile,
): FlowdocAnnotationsInfo {
  if (!isObject(value)) {
    throw invalidManifest('annotations must be an object');
  }
  const included = requireBoolean(value.included, 'annotations.included');
  const count = requireNonNegativeInteger(value.count, 'annotations.count');
  const file = requireInfoFile(
    value.file,
    'annotations.file',
    FLOWDOC_ANNOTATIONS_FILE,
    included,
  );
  // An absent or explicitly empty declaration is accepted for legacy v1
  // archives. The writer always emits included=true for archive, but readers
  // must still open archives produced before annotations existed.
  if (profile === 'content' && included) {
    throw invalidManifest(
      'the content profile must set annotations.included to false and ' +
        'annotations.file to null',
    );
  }
  if (!included && count !== 0) {
    throw invalidManifest(
      'annotations.count must be 0 when annotations are not included',
    );
  }
  return {included, file, count};
}

function validateHistoryInfo(
  value: unknown,
  profile: FlowdocProfile,
): FlowdocHistoryInfo {
  if (!isObject(value)) {
    throw invalidManifest('history must be an object');
  }
  const included = requireBoolean(value.included, 'history.included');
  const versions = requireNonNegativeInteger(value.versions, 'history.versions');
  const file = requireInfoFile(value.file, 'history.file', FLOWDOC_HISTORY_FILE, included);
  if (profile === 'content' && included) {
    throw invalidManifest(
      'the content profile must set history.included to false and ' +
        'history.file to null',
    );
  }
  if (!included && versions !== 0) {
    throw invalidManifest(
      'history.versions must be 0 when history is not included',
    );
  }
  return {included, file, versions};
}

/**
 * `file` must be exactly the expected file name when the section is
 * included, and exactly null when it is not.
 */
function requireInfoFile<F extends string>(
  value: unknown,
  field: string,
  file: F,
  included: boolean,
): F | null {
  if (included) {
    if (value !== file) {
      throw invalidManifest(`${field} must be '${file}'`);
    }
    return file;
  }
  if (value !== null) {
    throw invalidManifest(`${field} must be null when not included`);
  }
  return null;
}

function validateChecksums(value: unknown): Record<string, string> {
  if (!isObject(value)) {
    throw invalidManifest('checksums must be an object');
  }
  const checksums: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === FLOWDOC_MANIFEST_FILE) {
      throw invalidManifest(
        `checksum key '${key}' may not cover the manifest itself`,
      );
    }
    if (!isSafeRelativePath(key)) {
      throw invalidManifest(
        `checksum key '${key}' is not a safe relative path`,
      );
    }
    if (typeof entry !== 'string' || !CHECKSUM_VALUE_RE.test(entry)) {
      throw invalidManifest(
        `checksum for '${key}' must match sha256:<64 lowercase hex>`,
      );
    }
    checksums[key] = entry;
  }
  return checksums;
}

function validateWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw invalidManifest('warnings must be an array');
  }
  return value.map((entry, index) => requireWarning(entry, index));
}

function requireWarning(value: unknown, index: number): string {
  const field = `warnings[${index}]`;
  if (typeof value !== 'string') {
    throw invalidManifest(`${field} must be a string`);
  }
  if (value.length > MAX_WARNING_CHARS) {
    throw invalidManifest(
      `${field} must be at most ${MAX_WARNING_CHARS} characters`,
    );
  }
  rejectControlCharacters(value, field);
  return value;
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw invalidManifest(`${field} must be a boolean`);
  }
  return value;
}

function requirePositiveInteger(value: unknown, field: string): number {
  if (!isPositiveInteger(value)) {
    throw invalidManifest(`${field} must be a positive integer`);
  }
  return value;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (!isNonNegativeInteger(value)) {
    throw invalidManifest(`${field} must be a non-negative integer`);
  }
  return value;
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw invalidManifest(`${field} must be a UUID`);
  }
  return value;
}

function requireBoundedString(
  value: unknown,
  field: string,
  maxChars: number,
): string {
  if (typeof value !== 'string' || value === '') {
    throw invalidManifest(`${field} must be a non-empty string`);
  }
  if (value.length > maxChars) {
    throw invalidManifest(`${field} must be at most ${maxChars} characters`);
  }
  rejectControlCharacters(value, field);
  return value;
}

/** Mirrors the platform's document key rules (see `scope.ts`). */
function requireKey(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw invalidManifest(`${field} must be a non-empty string`);
  }
  rejectControlCharacters(value, field);
  if (Buffer.byteLength(value, 'utf8') > MAX_KEY_BYTES) {
    throw invalidManifest(`${field} must be at most ${MAX_KEY_BYTES} bytes`);
  }
  if (value.startsWith('/') || value.endsWith('/')) {
    throw invalidManifest(`${field} must not start or end with /`);
  }
  for (const segment of value.split('/')) {
    if (segment === '') {
      throw invalidManifest(`${field} must not contain empty segments`);
    }
    if (segment === '.' || segment === '..') {
      throw invalidManifest(`${field} must not contain . or .. segments`);
    }
  }
  return value;
}

function requireTimestamp(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    !ISO_TIMESTAMP_RE.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    throw invalidManifest(`${field} must be an ISO 8601 timestamp`);
  }
  return value;
}

function rejectControlCharacters(value: string, field: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw invalidManifest(`${field} must not contain control characters`);
  }
}

/** The ZIP entry path rules (see `zip.ts`), as a predicate. */
function isSafeRelativePath(path: string): boolean {
  if (
    path === '' ||
    Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path)
  ) {
    return false;
  }
  // Check both the raw and the NFC-normalized form so normalization can
  // never smuggle a traversal pattern past the segment rules.
  for (const candidate of new Set([path, path.normalize('NFC')])) {
    for (const segment of candidate.split('/')) {
      if (segment === '' || segment === '.' || segment === '..') {
        return false;
      }
    }
  }
  return true;
}
