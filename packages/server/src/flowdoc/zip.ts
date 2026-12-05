import {Readable} from 'node:stream';

import yauzl from 'yauzl';
import yazl from 'yazl';

import {FlowdocError} from './errors.js';
import type {FlowdocLimits} from './limits.js';
import {FLOWDOC_ASSETS_DIR} from './types.js';

export type FlowdocZipEntry = {path: string; bytes: Buffer; compress?: boolean};

const MAX_PATH_BYTES = 255;
const UNIX_FILE_TYPE_MASK = 0o170000;
const REGULAR_FILE_TYPE = 0o100000;
const DIRECTORY_FILE_TYPE = 0o040000;
const SYMLINK_FILE_TYPE = 0o120000;
const DOS_DIRECTORY_FLAG = 0x10;
const ENCRYPTION_FLAG = 0x1;
const STORED_METHOD = 0;
const DEFLATE_METHOD = 8;
const FIXED_MTIME = new Date(1980, 0, 1);
const FILE_MODE = 0o100644;

// ---------------------------------------------------------------------------
// Reader
// ---------------------------------------------------------------------------

/**
 * A validated, still-open FlowDoc ZIP archive.
 *
 * The whole central directory has been validated (no inflation happened);
 * `read()` opens a read stream only for the requested path, so callers can
 * read the manifest and compute the allowed entry set before inflating
 * anything else. `close()` releases the archive; `read()`/`close()` after
 * `close()` fail.
 */
export type FlowdocZip = {
  /** Validated central-directory entry names, in archive order. */
  paths: readonly string[];
  has(path: string): boolean;
  read(path: string): Promise<Buffer>;
  close(): Promise<void>;
};

/**
 * Opens a FlowDoc ZIP archive for selective extraction.
 *
 * Pass 1 walks the central directory and validates every entry's metadata
 * (count, names, duplicates after NFC normalization, regular-file-only Unix
 * type, encryption, compression method, declared sizes, compression ratios,
 * and totals) without inflating anything. Only then is the handle returned;
 * each `read()` enforces actual byte counts and the running actual total.
 */
export async function openFlowdocZip(
  bytes: Buffer,
  limits: FlowdocLimits,
): Promise<FlowdocZip> {
  const zipfile = await openZip(bytes);
  try {
    if (zipfile.entryCount > limits.maxEntries) {
      throw tooManyEntries(zipfile.entryCount, limits.maxEntries);
    }
    // eachEntry() conveys read errors through its promises. This listener is
    // a safety net so a stray yauzl "error" event can never crash the process.
    zipfile.on('error', () => {});
    const accepted = await validateCentralDirectory(zipfile, limits);
    const byName = new Map<string, AcceptedEntry>(
      accepted.map((candidate) => [candidate.name, candidate]),
    );
    const paths: readonly string[] = Object.freeze(
      accepted.map((candidate) => candidate.name),
    );
    let totalActualBytes = 0;
    let closed = false;

    return {
      paths,
      has: (path: string) => byName.has(path),
      read: async (path: string) => {
        if (closed) {
          throw new FlowdocError(
            500,
            'InternalStateUnavailable',
            'ZIP archive is closed',
          );
        }
        const found = byName.get(path);
        if (found === undefined) {
          throw new FlowdocError(
            400,
            'MissingEntry',
            `ZIP does not contain entry '${path}'`,
          );
        }
        const bytes = await inflateEntry(zipfile, found, limits, totalActualBytes);
        totalActualBytes += bytes.length;
        return bytes;
      },
      close: async () => {
        if (!closed) {
          closed = true;
          zipfile.close();
        }
      },
    };
  } catch (error) {
    zipfile.close();
    throw error;
  }
}

/**
 * Reads a FlowDoc ZIP archive into memory.
 *
 * Convenience wrapper over {@link openFlowdocZip}. When `allowedPaths` is
 * provided, every central-directory entry outside it is rejected with
 * `UnexpectedEntry` before anything is inflated; otherwise every entry is
 * read. The ZIP is always closed, including on error paths.
 */
export async function readFlowdocZip(
  bytes: Buffer,
  limits: FlowdocLimits,
  allowedPaths?: readonly string[],
): Promise<Map<string, Buffer>> {
  const zip = await openFlowdocZip(bytes, limits);
  try {
    if (allowedPaths !== undefined) {
      const allowed = new Set(allowedPaths);
      for (const path of zip.paths) {
        if (!allowed.has(path)) {
          throw new FlowdocError(
            400,
            'UnexpectedEntry',
            `ZIP contains unexpected entry '${path}'`,
          );
        }
      }
    }
    const files = new Map<string, Buffer>();
    for (const path of zip.paths) {
      files.set(path, await zip.read(path));
    }
    return files;
  } finally {
    await zip.close();
  }
}

type AcceptedEntry = {entry: yauzl.Entry; name: string};

function openZip(bytes: Buffer): Promise<yauzl.ZipFile> {
  return yauzl
    .fromBufferPromise(bytes, {
      // fromBuffer keeps the ZipFile open (autoClose is forced false), which
      // lets pass 2 open read streams after pass 1 has read every entry.
      autoClose: false,
      lazyEntries: true,
      validateEntrySizes: true,
      decodeStrings: true,
      // Required: with the default false, yauzl silently rewrites "\" in
      // entry names to "/". We must observe and reject backslash names.
      strictFileNames: true,
    })
    .catch((error: Error) => {
      throw mapYauzlError(error);
    });
}

async function validateCentralDirectory(
  zipfile: yauzl.ZipFile,
  limits: FlowdocLimits,
): Promise<AcceptedEntry[]> {
  const accepted: AcceptedEntry[] = [];
  const seenNames = new Set<string>();
  let totalUncompressedBytes = 0;

  try {
    for await (const entry of zipfile.eachEntry()) {
      if (accepted.length + 1 > limits.maxEntries) {
        throw tooManyEntries(accepted.length + 1, limits.maxEntries);
      }
      validateEntryMetadata(entry, limits);
      const name = entry.fileName;
      const normalizedName = name.normalize('NFC');
      if (seenNames.has(normalizedName)) {
        throw new FlowdocError(
          400,
          'DuplicateEntry',
          `Duplicate ZIP entry '${name}' after Unicode normalization`,
        );
      }
      seenNames.add(normalizedName);
      totalUncompressedBytes += entry.uncompressedSize;
      if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
        throw new FlowdocError(
          413,
          'PayloadTooLarge',
          `ZIP entries exceed the total uncompressed size limit ` +
            `(${limits.maxTotalUncompressedBytes} bytes)`,
        );
      }
      accepted.push({entry, name});
    }
  } catch (error) {
    throw error instanceof FlowdocError ? error : mapYauzlError(error as Error);
  }

  return accepted;
}

function validateEntryMetadata(
  entry: yauzl.Entry,
  limits: FlowdocLimits,
): void {
  const name = entry.fileName;
  const fileType = (entry.externalFileAttributes >>> 16) & UNIX_FILE_TYPE_MASK;

  if (
    name.endsWith('/') ||
    (entry.externalFileAttributes & DOS_DIRECTORY_FLAG) !== 0 ||
    fileType === DIRECTORY_FILE_TYPE
  ) {
    throw new FlowdocError(
      400,
      'DirectoryEntry',
      `ZIP entry '${name}' is a directory entry`,
    );
  }
  validateEntryPath(name);
  if (fileType === SYMLINK_FILE_TYPE) {
    throw new FlowdocError(
      400,
      'SymlinkEntry',
      `ZIP entry '${name}' is a symlink`,
    );
  }
  if (fileType !== REGULAR_FILE_TYPE) {
    throw new FlowdocError(
      400,
      'UnexpectedEntry',
      `ZIP entry '${name}' is not a regular file ` +
        `(${describeFileType(fileType)})`,
    );
  }
  if (
    entry.isEncrypted() ||
    (entry.generalPurposeBitFlag & ENCRYPTION_FLAG) !== 0
  ) {
    throw new FlowdocError(
      400,
      'EncryptedEntry',
      `ZIP entry '${name}' is encrypted`,
    );
  }
  if (
    entry.compressionMethod !== STORED_METHOD &&
    entry.compressionMethod !== DEFLATE_METHOD
  ) {
    throw new FlowdocError(
      400,
      'UnsupportedCompression',
      `ZIP entry '${name}' uses unsupported compression method ` +
        `${entry.compressionMethod}`,
    );
  }
  if (entry.uncompressedSize > limits.maxEntryBytes) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `ZIP entry '${name}' exceeds the per-entry size limit ` +
        `(${limits.maxEntryBytes} bytes)`,
    );
  }
  if (entry.compressedSize === 0 && entry.uncompressedSize > 0) {
    // Zero compressed bytes with declared data is an infinite ratio. Note:
    // for stored (method 0) entries yauzl's own size-consistency check can
    // reject first with InvalidZip ("size mismatch"); either way the entry
    // is refused before any inflation.
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `ZIP entry '${name}' declares an infinite compression ratio`,
    );
  }
  if (
    entry.compressedSize > 0 &&
    entry.uncompressedSize / entry.compressedSize > limits.maxCompressionRatio
  ) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `ZIP entry '${name}' exceeds the maximum compression ratio ` +
        `(${limits.maxCompressionRatio})`,
    );
  }
}

async function inflateEntry(
  zipfile: yauzl.ZipFile,
  accepted: AcceptedEntry,
  limits: FlowdocLimits,
  totalBytesSoFar: number,
): Promise<Buffer> {
  const stream = await openEntryStream(zipfile, accepted.entry);
  try {
    return await collectEntryBytes(
      accepted.entry,
      stream,
      limits,
      totalBytesSoFar,
    );
  } catch (error) {
    stream.destroy();
    throw error;
  }
}

function openEntryStream(
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
): Promise<Readable> {
  return zipfile.openReadStreamPromise(entry).catch((error: Error) => {
    throw mapYauzlError(error);
  });
}

function collectEntryBytes(
  entry: yauzl.Entry,
  stream: Readable,
  limits: FlowdocLimits,
  totalBytesSoFar: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;

    const settle = (settleFn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      settleFn();
    };
    const fail = (error: FlowdocError) => {
      settle(() => {
        stream.destroy();
        reject(error);
      });
    };

    stream.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > entry.uncompressedSize) {
        fail(
          new FlowdocError(
            400,
            'InvalidZip',
            `Invalid ZIP: entry '${entry.fileName}' inflated beyond its ` +
              `declared size (${entry.uncompressedSize} bytes)`,
          ),
        );
        return;
      }
      if (totalBytesSoFar + received > limits.maxTotalUncompressedBytes) {
        fail(
          new FlowdocError(
            413,
            'PayloadTooLarge',
            `ZIP entries exceed the total uncompressed size limit ` +
              `(${limits.maxTotalUncompressedBytes} bytes)`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => {
      settle(() => {
        if (received !== entry.uncompressedSize) {
          reject(
            new FlowdocError(
              400,
              'InvalidZip',
              `Invalid ZIP: entry '${entry.fileName}' inflated to ` +
                `${received} bytes but declared ${entry.uncompressedSize}`,
            ),
          );
          return;
        }
        resolve(Buffer.concat(chunks, received));
      });
    });
    // yauzl enforces declared sizes on the stream itself (validateEntrySizes);
    // any error it emits (including "too many"/"not enough bytes") lands here.
    stream.on('error', (error: Error) => {
      fail(mapYauzlError(error));
    });
  });
}

function mapYauzlError(error: Error): FlowdocError {
  const message = error.message;
  if (
    message.startsWith('invalid characters in fileName') ||
    message.startsWith('absolute path: ') ||
    message.startsWith('invalid relative path: ')
  ) {
    // yauzl's validateFileName() messages cover backslash, absolute, drive,
    // and ".." path attacks that it detects before emitting the entry.
    return new FlowdocError(
      400,
      'InvalidEntryPath',
      `Invalid ZIP entry path (${message})`,
    );
  }
  if (message.startsWith('strong encryption')) {
    return new FlowdocError(
      400,
      'EncryptedEntry',
      `ZIP entry uses unsupported strong encryption`,
    );
  }
  return new FlowdocError(400, 'InvalidZip', `Invalid ZIP: ${message}`);
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/**
 * Builds a FlowDoc ZIP archive from in-memory entries.
 *
 * Entry paths run through the same validation rules as the reader, entry
 * count/size/total limits are mirrored, `assets/*` entries are stored
 * uncompressed by default, and every entry gets a fixed mtime (1980-01-01)
 * and mode (0o100644) so archives are deterministic. The output is bounded
 * by `limits.maxBytes` twice: a preflight rejects inputs whose bytes already
 * exceed the cap before any work starts, and output collection is attached
 * before the first entry is added and aborts (destroying the stream, which
 * stops the build) the moment the running byte count crosses the cap.
 * The caller's entry order is preserved; callers that want deterministic
 * ordering must sort before calling.
 */
export async function writeFlowdocZip(
  entries: FlowdocZipEntry[],
  limits: FlowdocLimits,
): Promise<Buffer> {
  validateZipEntries(entries, limits);

  // Preflight: if the uncompressed inputs alone already exceed the archive
  // cap, the build can never be trusted to fit. Reject before any work.
  const inputBytes = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
  if (inputBytes > limits.maxBytes) {
    throw new FlowdocError(
      413,
      'PayloadTooLarge',
      `ZIP input already exceeds the maximum archive size ` +
        `(${limits.maxBytes} bytes)`,
    );
  }

  const zip = new yazl.ZipFile();
  // Attach data/error/end collection before adding any entry so output
  // starts flowing (and is bounded) from the very first byte.
  const collector = startZipOutputCollector(zip, limits.maxBytes);
  try {
    for (const entry of entries) {
      zip.addBuffer(entry.bytes, entry.path, {
        mtime: FIXED_MTIME,
        mode: FILE_MODE,
        compress: entry.compress ?? !isAssetPath(entry.path),
        forceDosTimestamp: true,
      });
      // Let yazl's writes flush into the collector, then stop the build at
      // this entry if the running output has already crossed the cap.
      await yieldToWrites();
      collector.check();
    }
    zip.end();
    return await collector.promise;
  } catch (error) {
    collector.fail(
      error instanceof FlowdocError
        ? error
        : new FlowdocError(
            500,
            'InternalStateUnavailable',
            `ZIP writer failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
    );
    throw error;
  }
}

function validateZipEntries(
  entries: FlowdocZipEntry[],
  limits: FlowdocLimits,
): void {
  if (entries.length > limits.maxEntries) {
    throw tooManyEntries(entries.length, limits.maxEntries);
  }
  const seenNames = new Set<string>();
  let totalBytes = 0;
  for (const entry of entries) {
    validateEntryPath(entry.path);
    const normalizedName = entry.path.normalize('NFC');
    if (seenNames.has(normalizedName)) {
      throw new FlowdocError(
        400,
        'DuplicateEntry',
        `Duplicate ZIP entry '${entry.path}' after Unicode normalization`,
      );
    }
    seenNames.add(normalizedName);
    if (entry.bytes.length > limits.maxEntryBytes) {
      throw new FlowdocError(
        413,
        'PayloadTooLarge',
        `ZIP entry '${entry.path}' exceeds the per-entry size limit ` +
          `(${limits.maxEntryBytes} bytes)`,
      );
    }
    totalBytes += entry.bytes.length;
    if (totalBytes > limits.maxTotalUncompressedBytes) {
      throw new FlowdocError(
        413,
        'PayloadTooLarge',
        `ZIP entries exceed the total uncompressed size limit ` +
          `(${limits.maxTotalUncompressedBytes} bytes)`,
      );
    }
  }
}

type ZipOutputCollector = {
  promise: Promise<Buffer>;
  /** Throws the recorded failure, if any, so loops can stop early. */
  check(): void;
  /** Records the failure, destroys the output stream, and rejects `promise`. */
  fail(error: FlowdocError): void;
};

function startZipOutputCollector(
  zip: yazl.ZipFile,
  maxBytes: number,
): ZipOutputCollector {
  const output = zip.outputStream as Readable;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let failure: FlowdocError | null = null;
  let finished = false;
  let resolvePromise!: (bytes: Buffer) => void;
  let rejectPromise!: (error: FlowdocError) => void;
  const promise = new Promise<Buffer>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });

  const fail = (error: FlowdocError) => {
    if (failure !== null || finished) {
      return;
    }
    failure = error;
    output.destroy();
    rejectPromise(error);
  };

  zip.on('error', (error: Error) => {
    fail(
      new FlowdocError(
        500,
        'InternalStateUnavailable',
        `ZIP writer failed: ${error.message}`,
      ),
    );
  });
  output.on('data', (chunk: Buffer) => {
    if (failure !== null) {
      return;
    }
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      fail(
        new FlowdocError(
          413,
          'PayloadTooLarge',
          `ZIP output exceeds the maximum archive size (${maxBytes} bytes) ` +
            `after ${totalBytes} bytes`,
        ),
      );
      return;
    }
    chunks.push(chunk);
  });
  output.on('end', () => {
    if (failure !== null || finished) {
      return;
    }
    finished = true;
    resolvePromise(Buffer.concat(chunks, totalBytes));
  });
  output.on('error', (error: Error) => {
    fail(
      new FlowdocError(
        500,
        'InternalStateUnavailable',
        `ZIP writer failed: ${error.message}`,
      ),
    );
  });
  // If the build loop detects the failure via check() and rethrows before
  // anyone awaits `promise`, this handler keeps the rejection from being
  // reported as unhandled.
  promise.catch(() => {});

  return {
    promise,
    check() {
      if (failure !== null) {
        throw failure;
      }
    },
    fail,
  };
}

function yieldToWrites(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

function validateEntryPath(path: string): void {
  if (Buffer.byteLength(path, 'utf8') > MAX_PATH_BYTES) {
    throw invalidEntryPath(path, 'is longer than 255 bytes');
  }
  if (path.includes('\0')) {
    throw invalidEntryPath(path, 'contains a NUL byte');
  }
  if (path.includes('\\')) {
    throw invalidEntryPath(path, 'contains a backslash');
  }
  if (path.startsWith('/')) {
    throw invalidEntryPath(path, 'is absolute');
  }
  if (/^[A-Za-z]:/.test(path)) {
    throw invalidEntryPath(path, 'has a drive prefix');
  }
  // Check both the stored and the NFC-normalized form so normalization can
  // never smuggle a traversal pattern past the segment rules.
  for (const candidate of new Set([path, path.normalize('NFC')])) {
    for (const segment of candidate.split('/')) {
      if (segment === '') {
        throw invalidEntryPath(path, 'has an empty path segment');
      }
      if (segment === '.' || segment === '..') {
        throw invalidEntryPath(path, `has a '${segment}' path segment`);
      }
    }
  }
}

function invalidEntryPath(path: string, reason: string): FlowdocError {
  return new FlowdocError(
    400,
    'InvalidEntryPath',
    `Invalid ZIP entry path '${path}': ${reason}`,
  );
}

function describeFileType(fileType: number): string {
  switch (fileType) {
    case 0:
      return 'no Unix file type';
    case 0o010000:
      return 'FIFO';
    case 0o020000:
      return 'character device';
    case 0o040000:
      return 'directory';
    case 0o060000:
      return 'block device';
    case 0o140000:
      return 'socket';
    default:
      return `Unix file type 0o${fileType.toString(8)}`;
  }
}

function isAssetPath(path: string): boolean {
  return (
    path === FLOWDOC_ASSETS_DIR || path.startsWith(`${FLOWDOC_ASSETS_DIR}/`)
  );
}

function tooManyEntries(count: number, limit: number): FlowdocError {
  return new FlowdocError(
    413,
    'PayloadTooLarge',
    `ZIP has too many entries (${count}, limit ${limit})`,
  );
}
