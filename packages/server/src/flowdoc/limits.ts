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
  importConcurrency: number;
  exportConcurrency: number;
  maxTotalNodes: number;
  maxWarnings: number;
  maxTotalPixels: number;
  maxDecryptedBytes: number;
  maxRequestDurationMs: number;
  maxExportBytes: number;
};

const KIB = 1024;
const MIB = 1024 * KIB;

const HARD_CAPS = {
  FLOWDOC_MAX_BYTES: 262_144_000,
  FLOWDOC_EXPORT_MAX_BYTES: 1_073_741_824,
  FLOWDOC_MAX_TOTAL_UNCOMPRESSED_BYTES: 524_288_000,
  FLOWDOC_IMPORT_CONCURRENCY: 4,
  FLOWDOC_EXPORT_CONCURRENCY: 8,
  FLOWDOC_MAX_TOTAL_NODES: 2_000_000,
  FLOWDOC_MAX_WARNINGS: 10_000,
  FLOWDOC_MAX_TOTAL_PIXELS: 200_000_000,
  FLOWDOC_MAX_DECRYPTED_BYTES: 1_073_741_824,
  FLOWDOC_MAX_REQUEST_MS: 600_000,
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
    importConcurrency: readLimit(
      source,
      'FLOWDOC_IMPORT_CONCURRENCY',
      1,
      HARD_CAPS.FLOWDOC_IMPORT_CONCURRENCY,
    ),
    exportConcurrency: readLimit(
      source,
      'FLOWDOC_EXPORT_CONCURRENCY',
      2,
      HARD_CAPS.FLOWDOC_EXPORT_CONCURRENCY,
    ),
    maxTotalNodes: readLimit(
      source,
      'FLOWDOC_MAX_TOTAL_NODES',
      500_000,
      HARD_CAPS.FLOWDOC_MAX_TOTAL_NODES,
    ),
    maxWarnings: readLimit(
      source,
      'FLOWDOC_MAX_WARNINGS',
      1_000,
      HARD_CAPS.FLOWDOC_MAX_WARNINGS,
    ),
    maxTotalPixels: readLimit(
      source,
      'FLOWDOC_MAX_TOTAL_PIXELS',
      80_000_000,
      HARD_CAPS.FLOWDOC_MAX_TOTAL_PIXELS,
    ),
    maxDecryptedBytes: readLimit(
      source,
      'FLOWDOC_MAX_DECRYPTED_BYTES',
      536_870_912,
      HARD_CAPS.FLOWDOC_MAX_DECRYPTED_BYTES,
    ),
    maxRequestDurationMs: readLimit(
      source,
      'FLOWDOC_MAX_REQUEST_MS',
      120_000,
      HARD_CAPS.FLOWDOC_MAX_REQUEST_MS,
    ),
    maxExportBytes: readLimit(
      source,
      'FLOWDOC_EXPORT_MAX_BYTES',
      262_144_000,
      HARD_CAPS.FLOWDOC_EXPORT_MAX_BYTES,
    ),
  };
}
