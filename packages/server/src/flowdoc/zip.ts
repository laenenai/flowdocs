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
 * Reads a FlowDoc ZIP archive into memory.
 *
 * Pass 1 walks the central directory and validates every entry's metadata
 * (count, names, duplicates after NFC normalization, Unix file type,
 * encryption, compression method, declared sizes, compression ratios, and
 * totals) without inflating anything. Pass 2 only starts once the whole
 * directory has passed, then inflates entries sequentially while enforcing
 * actual byte counts. Every failure path closes the ZIP and releases the
 * stream that was being read.
 */
export async function readFlowdocZip(
  bytes: Buffer,
  limits: FlowdocLimits,
): Promise<Map<string, Buffer>> {
  let zipfile: yauzl.ZipFile | null = null;
  try {
    zipfile = await openZip(bytes);
    if (zipfile.entryCount > limits.maxEntries) {
      throw tooManyEntries(zipfile.entryCount, limits.maxEntries);
    }
    // eachEntry() conveys read errors through its promises. This listener is
    // a safety net so a stray yauzl "error" event can never crash the process.
    zipfile.on('error', () => {});
    const accepted = await validateCentralDirectory(zipfile, limits);
    return await inflateEntries(zipfile, accepted, limits);
  } finally {
    zipfile?.close();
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

async function inflateEntries(
  zipfile: yauzl.ZipFile,
  accepted: AcceptedEntry[],
  limits: FlowdocLimits,
): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  let totalActualBytes = 0;

  for (const {entry, name} of accepted) {
    const stream = await openEntryStream(zipfile, entry);
    try {
      const bytes = await collectEntryBytes(entry, stream, limits, totalActualBytes);
      totalActualBytes += bytes.length;
      files.set(name, bytes);
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  return files;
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
 * and mode (0o100644) so archives are deterministic. The collected output is
 * rejected as soon as it grows beyond `limits.maxBytes`.
 */
export async function writeFlowdocZip(
  entries: FlowdocZipEntry[],
  limits: FlowdocLimits,
): Promise<Buffer> {
  validateZipEntries(entries, limits);

  const zip = new yazl.ZipFile();
  try {
    for (const entry of entries) {
      zip.addBuffer(entry.bytes, entry.path, {
        mtime: FIXED_MTIME,
        mode: FILE_MODE,
        compress: entry.compress ?? !isAssetPath(entry.path),
        forceDosTimestamp: true,
      });
    }
    zip.end();
    return await collectZipOutput(zip, limits.maxBytes);
  } catch (error) {
    (zip.outputStream as Readable).destroy();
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

function collectZipOutput(zip: yazl.ZipFile, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const output = zip.outputStream as Readable;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (error: FlowdocError) => {
      if (settled) {
        return;
      }
      settled = true;
      output.destroy();
      reject(error);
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
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(
          new FlowdocError(
            413,
            'PayloadTooLarge',
            `ZIP output exceeds the maximum archive size ` +
              `(${maxBytes} bytes)`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    output.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes));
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
