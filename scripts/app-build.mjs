#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import {installProcessCleanup, ROOT, run} from './app-stack.mjs';

const appDir = path.join(ROOT, 'apps/flowdoc-app');
const webDist = path.join(appDir, 'web/dist');
const embeddedDist = path.join(appDir, 'internal/webassets/dist');

installProcessCleanup();
try {
  await run('npm', ['run', 'build', '-w', 'flowdoc']);
  await run('npm', ['run', 'build', '-w', 'flowdoc-template-authoring']);
  await run('npm', ['run', 'build', '-w', '@flowdoc/app-web']);

  // Ship the pinned PDFium license/notices with the SPA as well as the npm
  // package; the license files are not part of the Vite source graph.
  const noticeDir = path.join(webDist, 'pdfium-notices');
  await fs.mkdir(noticeDir, {recursive: true});
  for (const name of ['LICENSE.md', 'THIRD_PARTY_NOTICES.md', 'provenance.json']) {
    await fs.copyFile(
      path.join(ROOT, 'packages/pdfium-wasm/vendor/pdfium', name),
      path.join(noticeDir, name),
    );
  }
  await fs.rm(embeddedDist, {recursive: true, force: true});
  await fs.cp(webDist, embeddedDist, {recursive: true});
  await fs.mkdir(path.join(ROOT, '.data'), {recursive: true});
  await run('go', [
    'build',
    '-tags',
    'embedspa',
    '-o',
    '../../.data/flowdoc-app',
    './cmd/flowdoc',
  ], {cwd: appDir});
  console.log('Built .data/flowdoc-app with the embedded SPA.');
} catch (error) {
  console.error(`app:build failed — ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  // internal/webassets/dist is only a temporary go:embed input. Its parent
  // package keeps the go files; the generated website stays ignored.
  await fs.rm(embeddedDist, {recursive: true, force: true});
}
