#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerDist = path.join(root, 'packages/pdf-viewer/dist');
const flowdocCss = path.join(root, 'packages/react/dist/index.css');
const engineSha256 =
  'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

function fail(message) {
  throw new Error(message);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : '';
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
    const detail = [stdout, stderr].filter(Boolean).join('\n');
    throw new Error(
      `${command} ${args.join(' ')} failed${detail ? `:\n${detail}` : `: ${errorMessage(error)}`}`,
      {cause: error},
    );
  }
}

function packWorkspace(workspace, tempDir) {
  const packOutput = run(
    'npm',
    ['pack', '-w', workspace, '--pack-destination', tempDir, '--json'],
    {cwd: root},
  );
  // The prepack build inherits stdout, so npm's JSON may follow lifecycle logs.
  return JSON.parse(packOutput.slice(packOutput.search(/^\[/m)));
}

function extractPack(pack, tempDir, packageDir) {
  mkdirSync(packageDir, {recursive: true});
  run('tar', [
    '-xzf',
    path.join(tempDir, pack[0].filename),
    '-C',
    packageDir,
    '--strip-components=1',
  ]);
}

function forbiddenSpecifier(specifier) {
  return (
    specifier === 'lexical' ||
    specifier.startsWith('lexical/') ||
    specifier.startsWith('@lexical/') ||
    specifier === 'yjs' ||
    specifier.startsWith('yjs/') ||
    specifier.startsWith('@hocuspocus/') ||
    specifier === 'flowdoc' ||
    specifier.startsWith('flowdoc/') ||
    /^\.\.\/(?:comments|assets)(?:\/|$)/.test(specifier)
  );
}

let tempDir;
try {
  for (const file of ['dist/index.js', 'dist/core.js', 'dist/provider.js', 'dist/index.css']) {
    if (!existsSync(path.join(root, 'packages/pdf-viewer', file))) {
      fail(`${file} is missing; run npm run build first`);
    }
  }
  if (!existsSync(flowdocCss)) {
    fail('packages/react/dist/index.css is missing; run npm run build first');
  }

  tempDir = mkdtempSync(path.join(tmpdir(), 'flowdoc-pdf-package-check-'));
  const tempModules = path.join(tempDir, 'node_modules');
  mkdirSync(tempModules, {recursive: true});

  const pack = packWorkspace('flowdoc-pdf', tempDir);
  const pdfiumPack = packWorkspace('pdfium-wasm', tempDir);
  const files = new Set(pack[0].files.map((entry) => entry.path));
  const required = [
    'dist/index.js',
    'dist/core.js',
    'dist/provider.js',
    'dist/pdfium.js',
    'dist/pdfWorker.js',
    'dist/pdfWorkerRenderer.js',
    'dist/index.css',
    'dist/index.d.ts',
    'dist/core.d.ts',
    'dist/provider.d.ts',
    'dist/pdfium.d.ts',
    'dist/engine/pdfium.wasm',
    'dist/engine/pdfium_wasm_bg.wasm',
    'dist/engine/LICENSE.md',
    'dist/engine/THIRD_PARTY_NOTICES.md',
    'dist/engine/provenance.json',
  ];
  for (const file of required) {
    if (!files.has(file)) fail(`tarball is missing ${file}`);
  }

  const packedViewer = path.join(tempModules, 'flowdoc-pdf');
  extractPack(pack, tempDir, packedViewer);
  extractPack(pdfiumPack, tempDir, path.join(tempModules, 'pdfium-wasm'));

  for (const dependency of ['react', 'react-dom', 'scheduler']) {
    cpSync(path.join(root, 'node_modules', dependency), path.join(tempModules, dependency), {
      recursive: true,
    });
  }
  for (const dependency of ['lexical', '@lexical', 'yjs', '@hocuspocus', 'flowdoc']) {
    if (existsSync(path.join(tempModules, dependency))) {
      fail(`isolated install unexpectedly contains ${dependency}`);
    }
  }

  writeFileSync(
    path.join(tempDir, 'smoke.mjs'),
    `import assert from 'node:assert/strict';
import {PdfViewer, memoryPdfAnnotations} from 'flowdoc-pdf/core';
import {PdfProvider} from 'flowdoc-pdf/provider';
import {
  PDFIUM_MODULE_ID,
  createPdfiumRenderer,
  createWorkerPdfRenderer,
} from 'flowdoc-pdf/pdfium';

for (const [name, value] of Object.entries({
  PdfViewer,
  PdfProvider,
  memoryPdfAnnotations,
  createWorkerPdfRenderer,
  createPdfiumRenderer,
})) {
  assert.notEqual(value, undefined, name + ' is missing');
}
assert.equal(PDFIUM_MODULE_ID, 'pdfium-wasm');
`,
  );
  run(process.execPath, ['smoke.mjs'], {cwd: tempDir});

  for (const file of [
    'dist/engine/pdfium.wasm',
    'dist/engine/pdfium_wasm_bg.wasm',
    'dist/pdfWorker.js',
  ]) {
    if (!existsSync(path.join(packedViewer, file))) {
      fail(`extracted flowdoc-pdf package is missing ${file}`);
    }
  }

  const engine = readFileSync(path.join(viewerDist, 'engine/pdfium.wasm'));
  const digest = createHash('sha256').update(engine).digest('hex');
  if (digest !== engineSha256) {
    fail(`dist/engine/pdfium.wasm sha256 ${digest} != ${engineSha256}`);
  }

  for (const file of readdirSync(viewerDist, {recursive: true})) {
    if (!/\.(js|d\.ts)$/.test(file)) continue;
    const source = readFileSync(path.join(viewerDist, file), 'utf8');
    const specifiers = source.matchAll(
      /\b(?:from\s+|import\s*\(?\s*|require\s*\(\s*)["']([^"']+)["']/g,
    );
    for (const match of specifiers) {
      if (forbiddenSpecifier(match[1])) {
        fail(`dist/${file} contains forbidden specifier ${match[1]}`);
      }
    }
  }

  const distScripts = readdirSync(viewerDist, {recursive: true}).filter((file) =>
    file.endsWith('.js'),
  );
  const distSource = distScripts
    .map((file) => readFileSync(path.join(viewerDist, file), 'utf8'))
    .join('\n');
  for (const asset of ['./pdfWorker.js', './engine/pdfium.wasm', './engine/pdfium_wasm_bg.wasm']) {
    if (!distSource.includes(asset)) {
      fail(`the built viewer does not reference ${asset}`);
    }
  }

  const css = readFileSync(flowdocCss, 'utf8');
  for (const selector of ['.lce-pdf-backdrop', '.lce-pdf-panel', '.lce-pdf-text-layer']) {
    if (!css.includes(selector)) fail(`flowdoc CSS is missing ${selector}`);
  }

  console.log('pdf package check passed');
} catch (error) {
  console.error(`pdf package check: ${errorMessage(error)}`);
  process.exitCode = 1;
} finally {
  if (tempDir) {
    try {
      rmSync(tempDir, {recursive: true, force: true});
    } catch (error) {
      console.error(`pdf package check: unable to remove ${tempDir}: ${errorMessage(error)}`);
      process.exitCode = 1;
    }
  }
}
