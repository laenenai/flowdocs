#!/usr/bin/env node
// Fail-closed assertion of the pinned PDFium security configuration.
//
// The prebuilt WASM does not contain an introspectable GN args record. This
// script verifies the reviewed npm registry identity, upstream release asset,
// exact recipe commit and vendored bytes. Recipe files are fetched at their
// immutable commit; npm identity is read only from vendored registry metadata.
// This is not an attestation that the upstream binary is reproducible.
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import process from 'node:process';

const ROOT = resolve(import.meta.dirname, '../..');
const PINS = {
  package: {
    name: '@hyzyla/pdfium',
    version: '3.0.1',
    tarballUrl: 'https://registry.npmjs.org/@hyzyla/pdfium/-/pdfium-3.0.1.tgz',
    tarballSha256: '39bb49c299b7e89bebb9d1614ca2353f8d8772542d87ca6dd5ad8e3bb1ddfeca',
    tarballIntegrity: 'sha512-/SyNGvZh/XVIKRrKtLpAzowo8nLKWXRz3bQ2yJxoHrYsvhkIuW1q2MlmvMqekMtfy7+eAHp5gOHlp2xwGj9niQ==',
  },
  upstream: {
    release: '8046d',
    revision: 'chromium/8046',
    assetUrl: 'https://github.com/paulocoutinhox/pdfium-lib/releases/download/8046d/wasm.zip',
    assetSha256: '062d10055de90a01120acf307ce16e0022021a32203f4aeae4877750f9a08427',
    // release/node/pdfium.esm.wasm inside the exact wasm.zip above.
    wasmSha256: 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c',
    recipeCommit: 'f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871',
    engine: 'pdfium-lib 8046d release, PDFium chromium/8046 branch, Emscripten 6.0.0, V8 and XFA disabled',
  },
  recipe: {
    'modules/common.py': '2ab347aabb4e57fbf95dfc2af53e4953eb8e2cfc55648d7bde513e819940b3b6',
    'modules/wasm.py': '4d27f2f35474b00ea0aa7e76a7c6bf1a4ab67cadc40534f4fc61c5f6ed5293f7',
    '.github/workflows/wasm.yml': 'cc937fcbc33440da2becf2b5a98978a85b22caf55a1315870a79b6341d5ad5cf',
    'extras/wasm/utils/custom.cpp': '8dfdb469c81c188c5cf3c21fc69aa44d3645720b6e34847cc7763fae79e8aa6c',
  },
  artifacts: {
    'pdfium.mjs': 'de147635311eaf58ed0a3047cc0a68d950855fd83062c263f8712493505b2ca6',
    'pdfium.wasm': 'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c',
  },
};

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readRepo(root, path) {
  return readFile(resolve(root, path));
}

async function fetchText(path, pins, fetchImpl) {
  const url = `https://raw.githubusercontent.com/paulocoutinhox/pdfium-lib/${pins.upstream.recipeCommit}/${path}`;
  const response = await fetchImpl(url);
  assert(response.ok, `unable to verify ${url}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert(sha256(bytes) === pins.recipe[path], `${url}: upstream recipe SHA-256 mismatch`);
  return bytes.toString('utf8');
}

function printEvidence(logger, evidence, passed) {
  logger.log('PDFIUM PREBUILT ENGINE ATTESTATION');
  for (const item of evidence) {
    logger.log(`${item.passed ? 'PASS' : 'FAIL'} ${item.name} ${item.value}${item.error ? ` — ${item.error}` : ''}`);
  }
  logger.log(`RESULT ${passed ? 'PASS' : 'FAIL'}`);
}

export async function runSecurityBuildAssertion({
  root = ROOT,
  pins = PINS,
  fetchImpl = fetch,
  logger = console,
} = {}) {
  const evidence = [];
  let failure;
  const check = (name, value, verify) => {
    try {
      verify();
      evidence.push({name, value, passed: true});
    } catch (error) {
      evidence.push({name, value, passed: false, error: error.message});
      throw error;
    }
  };

  try {
    const registry = JSON.parse(await readRepo(root, 'scripts/pdfium/npm-registry-metadata.json'));
    const provenance = JSON.parse(await readRepo(root, 'packages/pdfium-wasm/vendor/pdfium/provenance.json'));

    check('package', `${registry.name}@${registry.version}`, () => {
      assert(registry.name === pins.package.name, 'npm registry package name mismatch');
      assert(registry.version === pins.package.version, 'npm registry package version mismatch');
      assert(provenance.package === pins.package.name, 'vendored provenance package name mismatch');
      assert(provenance.version === pins.package.version, 'vendored provenance package version mismatch');
      assert(provenance.engine.build === pins.upstream.engine,
        'vendored engine descriptor drifted from the reviewed release');
    });

    check('tarball.integrity', `${registry.dist?.integrity}; sha256:${provenance.tarball?.sha256}`, () => {
      assert(registry.dist?.tarball === pins.package.tarballUrl, 'npm registry tarball URL mismatch');
      assert(registry.dist?.integrity === pins.package.tarballIntegrity, 'npm tarball integrity mismatch');
      assert(provenance.tarball?.url === pins.package.tarballUrl, 'vendored tarball URL mismatch');
      assert(provenance.tarball?.sha256 === pins.package.tarballSha256, 'vendored tarball SHA-256 mismatch');
    });

    try {
      assert(pins.upstream.assetUrl === `https://github.com/paulocoutinhox/pdfium-lib/releases/download/${pins.upstream.release}/wasm.zip`,
        'upstream release asset URL mismatch');
      assert(/^[0-9a-f]{64}$/.test(pins.upstream.assetSha256), 'upstream release asset SHA-256 is malformed');
      assert(pins.upstream.engine.includes(pins.upstream.release) && pins.upstream.engine.includes(pins.upstream.revision),
        'upstream engine descriptor does not identify the pinned release and revision');
      assert(pins.upstream.wasmSha256 === pins.artifacts['pdfium.wasm'],
        'upstream asset WASM identity mismatch');
      const response = await fetchImpl(pins.upstream.assetUrl);
      assert(response.ok, `unable to verify ${pins.upstream.assetUrl}: HTTP ${response.status}`);
      const archive = Buffer.from(await response.arrayBuffer());
      assert(sha256(archive) === pins.upstream.assetSha256, 'upstream release asset SHA-256 mismatch');
      evidence.push({
        name: 'upstream.asset',
        value: `${pins.upstream.release}/wasm.zip sha256:${pins.upstream.assetSha256} (${pins.upstream.revision})`,
        passed: true,
      });
    } catch (error) {
      evidence.push({
        name: 'upstream.asset',
        value: `${pins.upstream.release}/wasm.zip sha256:${pins.upstream.assetSha256} (${pins.upstream.revision})`,
        passed: false,
        error: error.message,
      });
      throw error;
    }

    try {
      const recipe = {};
      for (const path of Object.keys(pins.recipe)) recipe[path] = await fetchText(path, pins, fetchImpl);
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
      evidence.push({
        name: 'recipe.commit',
        value: `${pins.upstream.recipeCommit} (${Object.keys(pins.recipe).length} files; V8/XFA disabled)`,
        passed: true,
      });
    } catch (error) {
      evidence.push({
        name: 'recipe.commit',
        value: pins.upstream.recipeCommit,
        passed: false,
        error: error.message,
      });
      throw error;
    }

    for (const [path, expected] of Object.entries(pins.artifacts)) {
      const bytes = await readRepo(root, `packages/pdfium-wasm/vendor/pdfium/${path}`);
      check(`artifact.${path}`, `sha256:${expected}`, () => {
        assert(sha256(bytes) === expected, `${path}: vendored artifact SHA-256 mismatch`);
        assert(provenance.artifacts[path]?.sha256 === expected, `${path}: provenance SHA-256 mismatch`);
      });
    }

    // There is no PDFium GN switch for external streams: the C API requires an
    // FPDF_FILEACCESS callback. Memory-only loading is the compensating control.
    const glue = await readRepo(root, 'packages/pdfium-wasm/js/pdfium-glue.mjs');
    const source = glue.toString('utf8');
    check('facade', 'memory-only; no form/JS-action/XFA entry points', () => {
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
    });
  } catch (error) {
    failure = error;
  }

  printEvidence(logger, evidence, !failure);
  if (failure) throw failure;
  logger.log('residual: recipe+hash attestation does not prove binary GN args or reproducibility');
  return evidence;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runSecurityBuildAssertion().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
