export type FlowdocLimits = {
  maxBytes: number;
  maxEntries: number;
  maxTotalUncompressedBytes: number;
  maxEntryBytes: number;
  maxDocumentBytes: number;
  maxManifestBytes: number;
  maxCommentsBytes: number;
  maxHistoryBytes: number;
  maxAssets: number;
  maxCommentThreads: number;
  maxRepliesPerThread: number;
  maxHistoryVersions: number;
  maxDocumentNodes: number;
  maxDocumentDepth: number;
  maxCompressionRatio: number;
};

const KIB = 1024;
const MIB = 1024 * KIB;

const HARD_CAPS = {
  FLOWDOC_MAX_BYTES: 262_144_000,
  FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES: 524_288_000,
} as const;

function readLimit(
  source: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  hardCap?: number,
): number {
  const raw = source[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  if (hardCap !== undefined && value > hardCap) {
    throw new Error(`${name} must not exceed ${hardCap}`);
  }
  return value;
}

export function readFlowdocLimits(
  source: NodeJS.ProcessEnv = process.env,
): FlowdocLimits {
  return {
    maxBytes: readLimit(
      source,
      'FLOWDOC_MAX_BYTES',
      100 * MIB,
      HARD_CAPS.FLOWDOC_MAX_BYTES,
    ),
    maxEntries: readLimit(source, 'FLOWDOC_MAX_ENTRIES', 600),
    maxTotalUncompressedBytes: readLimit(
      source,
      'FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES',
      250 * MIB,
      HARD_CAPS.FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES,
    ),
    maxEntryBytes: readLimit(source, 'FLOWDOC_MAX_ENTRY_BYTES', 100 * MIB),
    maxDocumentBytes: readLimit(
      source,
      'FLOWDOC_MAX_DOCUMENT_BYTES',
      20 * MIB,
    ),
    maxManifestBytes: readLimit(
      source,
      'FLOWDOC_MAX_MANIFEST_BYTES',
      256 * KIB,
    ),
    maxCommentsBytes: readLimit(
      source,
      'FLOWDOC_MAX_COMMENTS_BYTES',
      20 * MIB,
    ),
    maxHistoryBytes: readLimit(
      source,
      'FLOWDOC_MAX_HISTORY_BYTES',
      100 * MIB,
    ),
    maxAssets: readLimit(source, 'FLOWDOC_MAX_ASSETS', 200),
    maxCommentThreads: readLimit(
      source,
      'FLOWDOC_MAX_COMMENT_THREADS',
      2_000,
    ),
    maxRepliesPerThread: readLimit(
      source,
      'FLOWDOC_MAX_REPLIES_PER_THREAD',
      100,
    ),
    maxHistoryVersions: readLimit(
      source,
      'FLOWDOC_MAX_HISTORY_VERSIONS',
      200,
    ),
    maxDocumentNodes: readLimit(
      source,
      'FLOWDOC_MAX_DOCUMENT_NODES',
      100_000,
    ),
    maxDocumentDepth: readLimit(
      source,
      'FLOWDOC_MAX_DOCUMENT_DEPTH',
      100,
    ),
    maxCompressionRatio: readLimit(
      source,
      'FLOWDOC_MAX_COMPRESSION_RATIO',
      200,
    ),
  };
}
