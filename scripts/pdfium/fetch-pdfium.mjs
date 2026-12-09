#!/usr/bin/env node
// Pins the prebuilt PDFium WASM engine into packages/pdfium-wasm/vendor/pdfium.
//
// The engine is @hyzyla/pdfium, a zero-dependency npm wrapper around PDFium
// compiled to WebAssembly by pdfium-lib. See
// docs/decisions/2026-12-09-pdfium-wasm-build.md for why this build is pinned
// instead of compiling PDFium from source with emsdk.
//
// The script verifies every artifact against a pinned SHA-256 before anything
// is written: a mismatched download is refused and the process exits non-zero.
// On success it writes vendor/pdfium/provenance.json recording what was
// fetched, from where, and under which licenses.
//
// Usage:
//   node scripts/pdfium/fetch-pdfium.mjs            # fetch if missing or stale
//   node scripts/pdfium/fetch-pdfium.mjs --force    # re-download even if present
import {createHash} from 'node:crypto';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import process from 'node:process';

const PIN = {
  package: '@hyzyla/pdfium',
  version: '3.0.1',
  tarballUrl: 'https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz',
  tarballSha256: '39bb49c299b7e89bebb9d1614ca2353f8d8772542d87ca6dd5ad8e3bb1ddfeca',
  // Upstream provenance, from the package's THIRD_PARTY_NOTICES.md:
  engine: {
    library: 'PDFium (https://pdfium.googlesource.com/pdfium/)',
    build: 'pdfium-lib 8046d release, PDFium chromium/8046 branch, Emscripten 6.0.0, V8 and XFA disabled',
    licenses:
      'MIT wrapper (@hyzyla/pdfium); PDFium BSD-3-Clause and Apache-2.0; full component list in THIRD_PARTY_NOTICES.md',
  },
  artifacts: {
    'pdfium.mjs': {source: 'package/dist/index.esm.js', sha256: 'de147635311eaf58ed0a3047cc0a68d950855fd83062c263f8712493505b2ca6'},
    'pdfium.wasm': {source: 'package/dist/pdfium.wasm', sha256: 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c'},
    'LICENSE.md': {source: 'package/LICENSE.md', sha256: '3cdfa16e7fd4a4aae35c174d0657ffeeea07ed7ad04eb3d4a5b6869117ba3f52'},
    'THIRD_PARTY_NOTICES.md': {source: 'package/THIRD_PARTY_NOTICES.md', sha256: 'dc3364229bd8fbb4313058e102a3780e09983c015c45f5b8019d99d3d36a0e99'},
  },
};

const VENDOR_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../packages/pdfium-wasm/vendor/pdfium',
);
const PROVENANCE_PATH = resolve(VENDOR_DIR, 'provenance.json');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// Minimal POSIX tar reader: enough for an npm pack tarball (ustar, regular
// files only, no extensions). Keeps the fetcher free of runtime dependencies.
function untar(buffer) {
  const files = new Map();
  let offset = 0;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('latin1').replace(/\0[\s\S]*$/, '');
    const size = Number.parseInt(header.subarray(124, 136).toString('latin1').trim(), 8);
    const type = String.fromCharCode(header[156]);
    offset += 512;
    if (name && (type === '0' || type === '\0')) {
      files.set(name, buffer.subarray(offset, offset + size));
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return files;
}

async function readIfPresent(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function provenance(tarballSha256) {
  return {
    package: PIN.package,
    version: PIN.version,
    decision: 'docs/decisions/2026-12-09-pdfium-wasm-build.md',
    tarball: {url: PIN.tarballUrl, sha256: tarballSha256},
    engine: PIN.engine,
    artifacts: PIN.artifacts,
    retrievedAt: new Date().toISOString(),
    fetchedBy: 'scripts/pdfium/fetch-pdfium.mjs',
  };
}

async function main() {
  const force = process.argv.includes('--force');
  let fetched = false;
  let tarballBuffer;
  let tarballSha256;

  if (!force) {
    // Verify-only fast path: if every pinned artifact is already present with
    // the pinned hash, no network access is needed.
    let present = true;
    for (const [out, {sha256: expected}] of Object.entries(PIN.artifacts)) {
      const actual = await readIfPresent(resolve(VENDOR_DIR, out));
      if (actual === null || sha256(actual) !== expected) {
        present = false;
        break;
      }
    }
    if (present) {
      console.log(`pdfium ${PIN.version} already vendored and verified in ${VENDOR_DIR}`);
      return;
    }
  }

  console.log(`downloading ${PIN.tarballUrl}`);
  const response = await fetch(PIN.tarballUrl);
  if (!response.ok) {
    console.error(`download failed: HTTP ${response.status} ${response.statusText}`);
    process.exitCode = 1;
    return;
  }
  tarballBuffer = Buffer.from(await response.arrayBuffer());
  tarballSha256 = sha256(tarballBuffer);
  if (tarballSha256 !== PIN.tarballSha256) {
    console.error(`refusing to install: tarball SHA-256 mismatch`);
    console.error(`  expected ${PIN.tarballSha256}`);
    console.error(`  actual   ${tarballSha256}`);
    process.exitCode = 1;
    return;
  }
  fetched = true;

  // Extract and verify before writing anything, so a partial or tampered
  // download can never leave a runnable-but-unknown engine behind.
  const files = untar(gunzipSync(tarballBuffer));
  const extracted = new Map();
  for (const [out, {source, sha256: expected}] of Object.entries(PIN.artifacts)) {
    const entry = files.get(source);
    if (entry === undefined) {
      console.error(`refusing to install: tarball is missing ${source}`);
      process.exitCode = 1;
      return;
    }
    const actual = sha256(entry);
    if (actual !== expected) {
      console.error(`refusing to install: ${source} SHA-256 mismatch`);
      console.error(`  expected ${expected}`);
      console.error(`  actual   ${actual}`);
      process.exitCode = 1;
      return;
    }
    extracted.set(out, entry);
  }

  await mkdir(VENDOR_DIR, {recursive: true});
  for (const [out, buffer] of extracted) {
    await writeFile(resolve(VENDOR_DIR, out), buffer);
    console.log(`verified and wrote ${out} (${buffer.length} bytes)`);
  }
  await writeFile(PROVENANCE_PATH, `${JSON.stringify(provenance(tarballSha256), null, 2)}\n`);
  console.log(`wrote provenance.json`);
  if (fetched) {
    console.log(`pinned ${PIN.package}@${PIN.version}: tarball ${PIN.tarballSha256}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
