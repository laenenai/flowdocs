#!/usr/bin/env node
// Fetches the Tier 2 public PDF fixtures listed in public-sources.json and
// verifies each byte stream against its pinned SHA-256 (and PDF magic).
//
//   node scripts/pdf-corpus/fetch-public.mjs
//   node scripts/pdf-corpus/fetch-public.mjs --manifest <path> --out <dir>
//
// The binaries are gitignored (packages/pdfium-wasm/test-fixtures/public/);
// only this manifest and the merged provenance entries are committed.
//
// Safety rules:
//   * a source is written only after its download matches the pinned hash;
//   * a run is all-or-nothing — if any source fails, no file is written;
//   * writes are atomic (temp file + rename), so an interrupted run never
//     leaves a truncated fixture that looks valid to a reader.
import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_MANIFEST = join(ROOT, 'scripts/pdf-corpus/public-sources.json');
const PROVENANCE = join(ROOT, 'scripts/pdf-corpus/provenance.json');
const USER_AGENT = 'pdf-corpus-fixture/1.0 (pdf block spike; dev@example.com)';
const TIMEOUT_MS = 180_000;
const PDF_MAGIC = Buffer.from('%PDF-');

class FetchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FetchError';
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readManifest(manifestPath) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new FetchError(`${manifestPath}: cannot read manifest (${error.message})`);
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.sources)) {
    throw new FetchError(`${manifestPath}: expected an object with a "sources" array`);
  }
  if (manifest.sources.length === 0) throw new FetchError(`${manifestPath}: no sources listed`);
  const ids = new Set();
  const files = new Set();
  for (const entry of manifest.sources) {
    const where = `${manifestPath}: source ${entry?.id ?? '<missing id>'}`;
    if (typeof entry?.id !== 'string' || !entry.id.trim()) throw new FetchError(`${where}: id is required`);
    if (ids.has(entry.id)) throw new FetchError(`${where}: duplicate id`);
    ids.add(entry.id);
    if (typeof entry.url !== 'string' || !/^https?:\/\//.test(entry.url)) {
      throw new FetchError(`${where}: url must be http(s)`);
    }
    if (typeof entry.file !== 'string' || !/^[a-z0-9][a-z0-9.-]*\.pdf$/.test(entry.file)) {
      throw new FetchError(`${where}: file must be a plain ".pdf" name`);
    }
    if (files.has(entry.file)) throw new FetchError(`${where}: duplicate file ${entry.file}`);
    files.add(entry.file);
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new FetchError(`${where}: sha256 must be 64 lowercase hex digits`);
    }
    if (typeof entry.license !== 'string' || !entry.license.trim()) {
      throw new FetchError(`${where}: license is required`);
    }
    if (typeof entry.retrievedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(entry.retrievedAt)) {
      throw new FetchError(`${where}: retrievedAt must be YYYY-MM-DD`);
    }
  }
  if (typeof manifest.directory !== 'string' || !manifest.directory.trim()) {
    throw new FetchError(`${manifestPath}: "directory" is required`);
  }
  return manifest;
}

// Provenance uses the same record shape as the generated Tier 1 fixtures,
// plus the pinned URL and retrieval date, and lives under a separate
// "publicFixtures" key: the binaries are gitignored, so tests that check
// every fixture in "fixtures" exists on disk must not see public entries.
export function publicProvenanceEntries(manifest) {
  const directory = manifest.directory.replace(/\/+$/, '');
  return manifest.sources.map((entry) => ({
    id: entry.id,
    path: `${directory}/${entry.file}`,
    source: `${entry.publisher ? `${entry.publisher}; ` : ''}${entry.url}`,
    license: entry.license,
    sha256: entry.sha256,
    notes: entry.notes ?? '',
    retrievedAt: entry.retrievedAt,
  }));
}

export function mergePublicProvenance(provenance, manifest) {
  if (!provenance || typeof provenance !== 'object') throw new FetchError('provenance must be an object');
  provenance.publicFixtures = publicProvenanceEntries(manifest);
  return provenance;
}

async function download(entry) {
  let response;
  try {
    response = await fetch(entry.url, {
      headers: {'user-agent': USER_AGENT, accept: 'application/pdf, */*;q=0.8'},
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new FetchError(`${entry.id}: request failed (${error.message})`);
  }
  if (!response.ok) {
    throw new FetchError(`${entry.id}: ${entry.url}: HTTP ${response.status} ${response.statusText}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw new FetchError(
      `${entry.id}: ${entry.url}: not a PDF (response starts with ${JSON.stringify(
        bytes.subarray(0, 16).toString('latin1'),
      )})`,
    );
  }
  return bytes;
}

// Returns {entry, bytes} for sources that need writing, or {entry, cached}.
async function verify(entry, outDir) {
  const destination = join(outDir, entry.file);
  if (existsSync(destination)) {
    const existing = readFileSync(destination);
    if (sha256(existing) === entry.sha256) return {entry, destination, cached: true};
  }
  const bytes = await download(entry);
  const actual = sha256(bytes);
  if (actual !== entry.sha256) {
    throw new FetchError(
      `${entry.id}: SHA-256 mismatch; refusing to write ${destination}\n` +
        `  url:      ${entry.url}\n` +
        `  expected: ${entry.sha256}\n` +
        `  actual:   ${actual}`,
    );
  }
  return {entry, destination, bytes, cached: false};
}

function parseArgs(argv) {
  const args = {manifest: undefined, out: undefined};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--manifest') args.manifest = argv[(index += 1)];
    else if (flag === '--out') args.out = argv[(index += 1)];
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new FetchError(`unknown argument: ${flag}`);
  }
  return args;
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`✗ ${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log('usage: node scripts/pdf-corpus/fetch-public.mjs [--manifest <path>] [--out <dir>]');
    return;
  }
  const manifestPath = args.manifest ? resolve(args.manifest) : DEFAULT_MANIFEST;
  const manifest = readManifest(manifestPath);
  const outDir = args.out ? resolve(args.out) : resolve(ROOT, manifest.directory);
  const usesRepoLayout = manifestPath === DEFAULT_MANIFEST && !args.out;

  // Phase 1: download and verify everything. Nothing touches the fixtures
  // directory until the whole set has been verified.
  const verified = [];
  for (const entry of manifest.sources) {
    try {
      const result = await verify(entry, outDir);
      verified.push(result);
      if (result.cached) console.log(`✓ ${entry.id}: cached (sha256 matches)`);
      else console.log(`✓ ${entry.id}: verified ${entry.sha256}`);
    } catch (error) {
      console.error(`✗ ${error.message}`);
      process.exitCode = 1;
    }
  }
  if (process.exitCode) {
    console.error('\nrefusing to write: the run did not verify every source');
    return;
  }

  // Phase 2: commit the verified set atomically, one temp file at a time.
  mkdirSync(outDir, {recursive: true});
  for (const result of verified) {
    if (result.cached) continue;
    const temporary = `${result.destination}.part`;
    try {
      writeFileSync(temporary, result.bytes);
      renameSync(temporary, result.destination);
    } catch (error) {
      rmSync(temporary, {force: true});
      throw error;
    }
    console.log(`  wrote ${result.entry.file} (${result.bytes.length} bytes)`);
  }

  if (usesRepoLayout) {
    const provenance = JSON.parse(readFileSync(PROVENANCE, 'utf8'));
    mergePublicProvenance(provenance, manifest);
    writeFileSync(PROVENANCE, `${JSON.stringify(provenance, null, 2)}\n`);
    console.log('✓ provenance: scripts/pdf-corpus/provenance.json (publicFixtures)');
  }
  console.log(`✓ ${manifest.sources.length} public fixtures verified in ${outDir}`);
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`✗ fetch-public failed: ${error.stack ?? error}`);
    process.exitCode = 1;
  });
}
