#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const viewerDist = path.join(root, 'packages/pdf-viewer/dist');
const flowdocCss = path.join(root, 'packages/react/dist/index.css');
const engineSha256 =
  'beeaf5bbff216d555fecec7cd486072838c4632a2272d31b52ef1fd05008fe7c';

function fail(message) {
  console.error(`pdf package check: ${message}`);
  process.exit(1);
}

for (const file of ['dist/index.js', 'dist/core.js', 'dist/provider.js', 'dist/index.css']) {
  if (!existsSync(path.join(root, 'packages/pdf-viewer', file))) {
    fail(`${file} is missing; run npm run build first`);
  }
}
if (!existsSync(flowdocCss)) {
  fail('packages/react/dist/index.css is missing; run npm run build first');
}

// `dist/core.js` must be a valid ESM module with no editor imports. The
// static scan below proves the absence of editor packages; this import
// proves the emitted file is loadable on its own.
await import(pathToFileURL(path.join(viewerDist, 'core.js')).href);

const packOutput = execFileSync('npm', ['pack', '-w', 'flowdoc-pdf', '--dry-run', '--json'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});
// The prepack build inherits stdout, so npm's JSON may follow lifecycle logs.
const pack = JSON.parse(packOutput.slice(packOutput.search(/^\[/m)));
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

const engine = readFileSync(path.join(viewerDist, 'engine/pdfium.wasm'));
const digest = createHash('sha256').update(engine).digest('hex');
if (digest !== engineSha256) {
  fail(`dist/engine/pdfium.wasm sha256 ${digest} != ${engineSha256}`);
}

for (const file of readdirSync(viewerDist, {recursive: true})) {
  if (!/\.(js|d\.ts)$/.test(file)) continue;
  const source = readFileSync(path.join(viewerDist, file), 'utf8');
  if (/\bfrom\s+["'](lexical|yjs|@hocuspocus)/.test(source)) {
    fail(`dist/${file} imports an editor package`);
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
