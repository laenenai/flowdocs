// Test-only helpers for hand-crafting raw ZIP archives with hostile metadata.
// Production code must never import this file.
//
// `makeRawZip` writes local file headers, file data, a central directory, and
// an end-of-central-directory record so tests can control names, Unix modes,
// directory flags, encryption flags, compression methods, and declared sizes.
// Encrypted entries keep plaintext data because the reader rejects them before
// inflating anything. Entries that override a declared size deliberately lie
// in the headers; the payload bytes are always written in full.

import {deflateRawSync} from 'node:zlib';

export type RawZipEntry = {
  path: string;
  bytes: Buffer;
  /** Unix mode placed in the external file attributes. Default 0o100644. */
  mode?: number;
  /** Marks a directory entry: trailing '/' plus the DOS directory flag. */
  directory?: boolean;
  /** Sets general purpose bit 0 (traditional encryption). */
  encrypted?: boolean;
  /** Compression method. Default 8 (deflate); 0 stores the bytes verbatim. */
  method?: number;
  /** Overrides the declared uncompressed size in both headers. */
  declaredUncompressedSize?: number;
  /** Overrides the declared compressed size in both headers. */
  declaredCompressedSize?: number;
};

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const VERSION_MADE_BY_UNIX = 0x031e;
const DOS_DIRECTORY_FLAG = 0x10;
const ENCRYPTED_FLAG = 0x1;
const UTF8_FLAG = 0x800;

export function makeRawZip(entries: RawZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const raw of entries) {
    const isDirectory = raw.directory === true;
    const path =
      isDirectory && !raw.path.endsWith('/') ? `${raw.path}/` : raw.path;
    const nameBytes = Buffer.from(path, 'utf8');
    const method = raw.method ?? 8;
    const flags = UTF8_FLAG | (raw.encrypted === true ? ENCRYPTED_FLAG : 0);
    const mode = isDirectory
      ? (raw.mode ?? 0o40755)
      : (raw.mode ?? 0o100644);
    const data = isDirectory
      ? Buffer.alloc(0)
      : method === 8
        ? deflateRawSync(raw.bytes)
        : raw.bytes;
    const crc = isDirectory ? 0 : crc32(raw.bytes);
    const compressedSize = raw.declaredCompressedSize ?? data.length;
    const uncompressedSize =
      raw.declaredUncompressedSize ?? (isDirectory ? 0 : raw.bytes.length);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(
      ((mode << 16) | (isDirectory ? DOS_DIRECTORY_FLAG : 0)) >>> 0,
      38,
    );
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, end]);
}
