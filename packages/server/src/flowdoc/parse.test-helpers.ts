// Test-only helpers for unpacking and tampering with built FlowDoc archives.
// Production code must never import this file.
//
// Every rebuild goes through `writeFlowdocZip`, so patched archives stay
// structurally valid ZIPs and the tests only differ from a real archive in
// the exact bytes under test.

import {createHash} from 'node:crypto';
import sharp from 'sharp';

import {readFlowdocLimits} from './limits.js';
import {FLOWDOC_MANIFEST_FILE} from './types.js';
import {readFlowdocZip, writeFlowdocZip, type FlowdocZipEntry} from './zip.js';

const limits = readFlowdocLimits({} as NodeJS.ProcessEnv);

/**
 * The manifest shape the tampering helpers are allowed to touch. The parser
 * re-validates everything, so edits may deliberately leave the manifest
 * inconsistent with the archive contents.
 */
export type TamperedManifest = {
  features: Record<string, boolean>;
  assets: Array<{
    id: string;
    path: string;
    mimeType: string;
    byteSize: number;
    width: number;
    height: number;
    sha256: string;
  }>;
  checksums: Record<string, string>;
  [key: string]: unknown;
};

export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** A real 4×4 JPEG, so a MIME-mismatch archive still carries decodable bytes. */
export async function makeJpegBytes(): Promise<Buffer> {
  return sharp({
    create: {
      width: 4,
      height: 4,
      channels: 3,
      background: {r: 200, g: 100, b: 50},
    },
  })
    .jpeg()
    .toBuffer();
}

function serializeJson(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function compareByteWise(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rebuilds an archive from a path→bytes record: manifest first, rest sorted. */
export async function rebuildZip(
  files: Record<string, Buffer>,
): Promise<Buffer> {
  const entries: FlowdocZipEntry[] = Object.entries(files).map(
    ([path, bytes]) => ({path, bytes}),
  );
  entries.sort((a, b) =>
    a.path === FLOWDOC_MANIFEST_FILE
      ? -1
      : b.path === FLOWDOC_MANIFEST_FILE
        ? 1
        : compareByteWise(a.path, b.path),
  );
  return writeFlowdocZip(entries, limits);
}

async function readFiles(bytes: Buffer): Promise<Map<string, Buffer>> {
  return readFlowdocZip(bytes, limits);
}

async function readManifest(files: Map<string, Buffer>): Promise<TamperedManifest> {
  return JSON.parse(files.get(FLOWDOC_MANIFEST_FILE)!.toString()) as TamperedManifest;
}

async function rewriteManifest(
  files: Map<string, Buffer>,
  manifest: TamperedManifest,
): Promise<Buffer> {
  files.set(FLOWDOC_MANIFEST_FILE, serializeJson(manifest));
  return rebuildZip(Object.fromEntries(files));
}

export async function appendZipEntry(
  bytes: Buffer,
  path: string,
  data: Buffer,
): Promise<Buffer> {
  const files = await readFiles(bytes);
  files.set(path, data);
  return rebuildZip(Object.fromEntries(files));
}

export async function replaceZipEntry(
  bytes: Buffer,
  path: string,
  data: Buffer,
): Promise<Buffer> {
  const files = await readFiles(bytes);
  if (!files.has(path)) {
    throw new Error(`replaceZipEntry: archive has no entry '${path}'`);
  }
  files.set(path, data);
  return rebuildZip(Object.fromEntries(files));
}

export async function removeZipEntry(
  bytes: Buffer,
  path: string,
): Promise<Buffer> {
  const files = await readFiles(bytes);
  if (!files.delete(path)) {
    throw new Error(`removeZipEntry: archive has no entry '${path}'`);
  }
  return rebuildZip(Object.fromEntries(files));
}

/**
 * Replaces one entry and rewrites its manifest checksum, so the tampered
 * bytes themselves get validated instead of failing the checksum first.
 */
export async function replaceZipEntryAndRechecksum(
  bytes: Buffer,
  path: string,
  data: Buffer,
): Promise<Buffer> {
  if (path === FLOWDOC_MANIFEST_FILE) {
    throw new Error('replaceZipEntryAndRechecksum: the manifest has no checksum');
  }
  const files = await readFiles(bytes);
  const manifest = await readManifest(files);
  manifest.checksums[path] = `sha256:${sha256Hex(data)}`;
  files.set(path, data);
  return rewriteManifest(files, manifest);
}

/**
 * Replaces an asset and rewrites the manifest so the checksum, `byteSize`,
 * and `sha256` all describe the new bytes — leaving the declared
 * `mimeType` as the only lie the parser has to catch.
 */
export async function replaceAssetAndRechecksum(
  bytes: Buffer,
  assetPath: string,
  data: Buffer,
): Promise<Buffer> {
  const files = await readFiles(bytes);
  const manifest = await readManifest(files);
  const entry = manifest.assets.find((asset) => asset.path === assetPath);
  if (entry === undefined) {
    throw new Error(`replaceAssetAndRechecksum: no asset entry '${assetPath}'`);
  }
  entry.byteSize = data.length;
  entry.sha256 = sha256Hex(data);
  manifest.checksums[assetPath] = `sha256:${sha256Hex(data)}`;
  files.set(assetPath, data);
  return rewriteManifest(files, manifest);
}

/** Parses the manifest JSON, applies `edit`, and rebuilds the archive. */
export async function editManifest(
  bytes: Buffer,
  edit: (manifest: TamperedManifest) => void,
): Promise<Buffer> {
  const files = await readFiles(bytes);
  const manifest = await readManifest(files);
  edit(manifest);
  return rewriteManifest(files, manifest);
}
