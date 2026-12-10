// Hermetic tests for the reviewed prebuilt-engine attestation.
// Run: node --test scripts/pdfium/assert-security-build.test.mjs
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {after, test} from 'node:test';

import {runSecurityBuildAssertion} from './assert-security-build.mjs';

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, {recursive: true, force: true});
});

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const RECIPE = {
  'modules/common.py': `def get_build_args():\n    enable_v8=False,\n    args.append(f"pdf_enable_v8={str(enable_v8).lower()}")\n    args.append(f"pdf_enable_xfa={str(enable_v8).lower()}")\n`,
  'modules/wasm.py': 'args = cm.get_build_args(\n',
  '.github/workflows/wasm.yml': 'python3 make.py build-pdfium-${{ matrix.config.target }}\n',
  'extras/wasm/utils/custom.cpp': 'config.m_pIsolate = nullptr;\nconfig.m_v8EmbedderSlot = 0;\n',
};
const ARTIFACT_BYTES = {
  'pdfium.mjs': Buffer.from('reviewed wrapper\n'),
  'pdfium.wasm': Buffer.from('reviewed upstream wasm\n'),
};
const UPSTREAM_ARCHIVE = Buffer.from('reviewed upstream wasm.zip\n');

function fixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pdfium-build-attestation-'));
  roots.push(root);
  const artifacts = Object.fromEntries(
    Object.entries(ARTIFACT_BYTES).map(([name, bytes]) => [name, sha256(bytes)]),
  );
  const pins = {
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
      assetSha256: sha256(UPSTREAM_ARCHIVE),
      wasmSha256: artifacts['pdfium.wasm'],
      recipeCommit: 'f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871',
      engine: 'pdfium-lib 8046d release, PDFium chromium/8046 branch, Emscripten 6.0.0, V8 and XFA disabled',
    },
    recipe: Object.fromEntries(Object.entries(RECIPE).map(([path, text]) => [path, sha256(text)])),
    artifacts,
    ...overrides.pins,
  };
  const registry = {
    name: pins.package.name,
    version: pins.package.version,
    dist: {
      tarball: pins.package.tarballUrl,
      integrity: pins.package.tarballIntegrity,
      ...overrides.dist,
    },
  };
  const provenance = {
    package: pins.package.name,
    version: pins.package.version,
    tarball: {url: pins.package.tarballUrl, sha256: pins.package.tarballSha256},
    engine: {build: pins.upstream.engine},
    artifacts: Object.fromEntries(
      Object.entries(pins.artifacts).map(([name, hash]) => [name, {sha256: hash}]),
    ),
  };
  const files = {
    'scripts/pdfium/npm-registry-metadata.json': JSON.stringify(registry),
    'packages/pdfium-wasm/vendor/pdfium/provenance.json': JSON.stringify(provenance),
    'packages/pdfium-wasm/js/pdfium-glue.mjs': 'module._FPDF_LoadMemDocument(ptr, bytes.length, 0)\n',
  };
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), {recursive: true});
    writeFileSync(absolute, contents);
  }
  for (const [name, bytes] of Object.entries(ARTIFACT_BYTES)) {
    writeFileSync(join(root, 'packages/pdfium-wasm/vendor/pdfium', name), bytes);
  }
  return {root, pins};
}

async function run(workspace, overrides = {}) {
  const output = [];
  const requested = [];
  const options = {
    root: workspace.root,
    pins: workspace.pins,
    logger: {log: (line) => output.push(line)},
    fetchImpl: async (url) => {
      requested.push(url);
      if (url === workspace.pins.upstream.assetUrl) {
        return new Response(overrides.archive ?? UPSTREAM_ARCHIVE);
      }
      const path = Object.keys(RECIPE).find((name) => url.endsWith(`/${name}`));
      if (!path) return new Response('not found', {status: 404});
      return new Response(overrides.recipe?.[path] ?? RECIPE[path]);
    },
  };
  const execute = () => runSecurityBuildAssertion(options);
  return {execute, output, requested};
}

test('prints PASS evidence for the package, release asset, recipe, and artifacts', async () => {
  const workspace = fixture();
  const {execute, output, requested} = await run(workspace);

  await execute();

  const evidence = output.join('\n');
  assert.match(evidence, /PASS package @hyzyla\/pdfium@3\.0\.1/);
  assert.match(evidence, /PASS tarball\.integrity sha512-\/SyNGvZh/);
  assert.match(evidence, new RegExp(`PASS upstream\\.asset 8046d/wasm\\.zip sha256:${workspace.pins.upstream.assetSha256}`));
  assert.match(evidence, /PASS recipe\.commit f2bed3c8bd49569a6b5c2a0df3a1ae0def3d8871/);
  assert.match(evidence, new RegExp(`PASS artifact\\.pdfium\\.mjs sha256:${workspace.pins.artifacts['pdfium.mjs']}`));
  assert.match(evidence, new RegExp(`PASS artifact\\.pdfium\\.wasm sha256:${workspace.pins.artifacts['pdfium.wasm']}`));
  assert.match(evidence, /RESULT PASS/);
  assert.equal(requested.length, 5);
  const recipeRequests = requested.filter((url) => url.includes('raw.githubusercontent.com'));
  assert.equal(recipeRequests.length, 4);
  assert.ok(recipeRequests.every((url) => url.includes(workspace.pins.upstream.recipeCommit)));
  assert.ok(requested.every((url) => !url.startsWith('https://registry.npmjs.org/')));
});

test('rejects swapped npm integrity without contacting the registry', async () => {
  const workspace = fixture({dist: {integrity: 'sha512-swapped'}});
  const {execute, output, requested} = await run(workspace);

  await assert.rejects(execute(), /npm tarball integrity mismatch/);

  assert.match(output.join('\n'), /FAIL tarball\.integrity sha512-swapped/);
  assert.match(output.join('\n'), /RESULT FAIL/);
  assert.equal(requested.length, 0);
});

test('rejects changed bytes in the upstream release archive', async () => {
  const workspace = fixture();
  const {execute, output} = await run(workspace, {
    archive: Buffer.from('tampered upstream wasm.zip\n'),
  });

  await assert.rejects(execute(), /upstream release asset SHA-256 mismatch/);

  assert.match(output.join('\n'), /FAIL upstream\.asset/);
  assert.match(output.join('\n'), /RESULT FAIL/);
});

test('rejects an upstream release asset that does not contain the pinned WASM', async () => {
  const workspace = fixture();
  workspace.pins.upstream.wasmSha256 = '0'.repeat(64);
  const {execute, output} = await run(workspace);

  await assert.rejects(execute(), /upstream asset WASM identity mismatch/);

  assert.match(output.join('\n'), /FAIL upstream\.asset/);
  assert.match(output.join('\n'), /RESULT FAIL/);
});

test('rejects changed bytes from the reviewed recipe commit', async () => {
  const workspace = fixture();
  const {execute, output} = await run(workspace, {
    recipe: {'modules/common.py': `${RECIPE['modules/common.py']}# unreviewed change\n`},
  });

  await assert.rejects(execute(), /upstream recipe SHA-256 mismatch/);

  assert.match(output.join('\n'), /FAIL recipe\.commit/);
  assert.match(output.join('\n'), /RESULT FAIL/);
});

test('still rejects a modified vendored WASM artifact', async () => {
  const workspace = fixture();
  writeFileSync(
    join(workspace.root, 'packages/pdfium-wasm/vendor/pdfium/pdfium.wasm'),
    'tampered wasm\n',
  );
  const {execute, output} = await run(workspace);

  await assert.rejects(execute(), /pdfium\.wasm: vendored artifact SHA-256 mismatch/);

  assert.match(output.join('\n'), /FAIL artifact\.pdfium\.wasm/);
  assert.match(output.join('\n'), /RESULT FAIL/);
});
