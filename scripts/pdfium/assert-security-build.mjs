#!/usr/bin/env node
// Fail-closed assertion of the pinned PDFium security configuration.
//
// The prebuilt WASM does not contain an introspectable GN args record. This
// script verifies (1) the exact upstream recipe that produced release 8046d,
// (2) the SHA-256 pinned npm artifacts, and (3) that FlowDoc never selects the
// external-stream, form-fill, JavaScript-action, or XFA entry points. The lack
// of binary-level GN introspection remains an explicitly accepted residual
// risk in docs/security/PDF_WASM_THREAT_MODEL.md; this is not an attestation
// that the upstream binary is reproducible.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import process from 'node:process';

const ROOT = resolve(import.meta.dirname, '../..');
const UPSTREAM_COMMIT = 'f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871';
const RECIPE = {
  'modules/common.py': '2ab347aabb4e57fbf95dfc2af53e4953eb8e2cfc55648d7bde513e819940b3b6',
  'modules/wasm.py': '4d27f2f35474b00ea0aa7e76a7c6bf1a4ab67cadc40534f4fc61c5f6ed5293f7',
  '.github/workflows/wasm.yml': 'cc937fcbc33440da2becf2b5a98978a85b22caf55a1315870a79b6341d5ad5cf',
  'extras/wasm/utils/custom.cpp': '8dfdb469c81c188c5cf3c21fc69aa44d3645720b6e34847cc7763fae79e8aa6c',
};
const ARTIFACTS = {
  'pdfium.mjs': 'de147635311eaf58ed0a3047cc0a68d950855fd83062c263f8712493505b2ca6',
  'pdfium.wasm': 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c',
};
const EXPECTED_ENGINE = 'pdfium-lib 8046d release, PDFium chromium/8046 branch, Emscripten 6.0.0, V8 and XFA disabled';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readRepo(path) {
  return readFile(resolve(ROOT, path));
}

async function fetchText(path) {
  const url = `https://raw.githubusercontent.com/paulocoutinhox/pdfium-lib/${UPSTREAM_COMMIT}/${path}`;
  const response = await fetch(url);
  assert(response.ok, `unable to verify ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(sha256(bytes) === RECIPE[path], `${url}: upstream recipe SHA-256 mismatch`);
  return bytes.toString('utf8');
}

async function main() {
  const recipe = {};
  for (const path of Object.keys(RECIPE)) recipe[path] = await fetchText(path);

  const common = recipe['modules/common.py'];
  assert(/def get_build_args\([\s\S]*?enable_v8=False,/.test(common),
    'upstream get_build_args no longer defaults enable_v8=False');
  assert(common.includes('args.append(f"pdf_enable_v8={str(enable_v8).lower()}")'),
    'pdf_enable_v8 is not tied to the disabled default');
  assert(common.includes('args.append(f"pdf_enable_xfa={str(enable_v8).lower()}")'),
    'pdf_enable_xfa is not tied to the disabled default');
  const wasm = recipe['modules/wasm.py'];
  assert(wasm.includes('args = cm.get_build_args('),
    'WASM build does not use the reviewed argument builder');
  assert(!/enable_v8\s*=\s*True/.test(wasm), 'WASM build overrides enable_v8 to true');
  assert(recipe['.github/workflows/wasm.yml'].includes('python3 make.py build-pdfium-${{ matrix.config.target }}'),
    'release workflow no longer invokes the pinned WASM build path');
  const init = recipe['extras/wasm/utils/custom.cpp'];
  assert(init.includes('config.m_pIsolate = nullptr;'), 'PDFium initialization enables a V8 isolate');
  assert(init.includes('config.m_v8EmbedderSlot = 0;'), 'PDFium initialization enables a V8 embedder slot');

  const provenance = JSON.parse(await readRepo('packages/pdfium-wasm/vendor/pdfium/provenance.json'));
  assert(provenance.engine.build === EXPECTED_ENGINE,
    'vendored engine descriptor drifted from the reviewed release');
  for (const [path, expected] of Object.entries(ARTIFACTS)) {
    const bytes = await readRepo(`packages/pdfium-wasm/vendor/pdfium/${path}`);
    assert(sha256(bytes) === expected, `${path}: vendored artifact SHA-256 mismatch`);
    assert(provenance.artifacts[path]?.sha256 === expected, `${path}: provenance SHA-256 mismatch`);
  }

  // There is no PDFium GN switch for "external streams": the C API requires the
  // host to register an FPDF_FILEACCESS callback via FPDF_LoadCustomDocument.
  // Memory-only loading and never selecting those host callbacks is the control.
  const glue = await readRepo('packages/pdfium-wasm/js/pdfium-glue.mjs');
  const source = glue.toString('utf8');
  assert(source.includes('module._FPDF_LoadMemDocument(ptr, bytes.length, 0)'),
    'facade no longer uses memory-only document loading');
  for (const forbidden of [
    'module._FPDF_LoadCustomDocument(',
    'module._FPDFDOC_InitFormFillEnvironment(',
    'module._FPDF_LoadXFA(',
    'module._FORM_DoDocumentJSAction(',
    'module._FORM_DoDocumentOpenAction(',
    'module._FORM_DoDocumentAAction(',
    'module._FORM_DoPageAAction(',
  ]) {
    assert(!source.includes(forbidden), `facade selects forbidden PDFium entry point ${forbidden}`);
  }

  console.log(`PDFium security recipe verified at pdfium-lib ${UPSTREAM_COMMIT}`);
  console.log('pdf_enable_v8=false; pdf_enable_xfa=false; Emscripten init has no V8 isolate');
  console.log('vendored pdfium.mjs/pdfium.wasm SHA-256 verified; facade is memory-only with no action/form/XFA entry points');
  console.log('residual: prebuilt WASM GN args are not introspectable; recipe+hash assertion is not reproducible-build attestation');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
