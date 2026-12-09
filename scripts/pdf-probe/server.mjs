#!/usr/bin/env node
// Static file server for the PDF worker rendering probe, rooted at the
// repository root so the pdfium-wasm package entry resolves its relative
// pkg/ and vendor/ URLs (and the test fixtures) as production hosting will.
// Playwright's webServer (scripts/pdf-probe/playwright.config.ts) starts it
// before the probe specs run; it also serves a 200 at "/" so the readiness
// poll succeeds, and binds all interfaces so a real iPad can reach it over
// the LAN for the manual checklist (mind the secure-context caveat there:
// Web Crypto, which the pinned-engine SHA-256 check needs, is only exposed
// on localhost or HTTPS).
import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, join, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const port = Number(process.env.PDF_PROBE_PORT) || 4719;

// WebKit and Chromium refuse module scripts and wasm streaming responses
// served without a JavaScript or application/wasm content type.
const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
};

createServer(async (request, response) => {
  try {
    const {pathname} = new URL(request.url, 'http://localhost');
    if (pathname === '/') {
      response.writeHead(200, {'content-type': 'text/plain; charset=utf-8'});
      response.end('pdf-probe static server');
      return;
    }
    const file = resolve(join(root, decodeURIComponent(pathname)));
    if (!file.startsWith(root + sep)) throw new Error('path escapes the repo root');
    const stats = await stat(file); // Missing files fall through to 404 below.
    if (!stats.isFile()) throw new Error('not a file');
    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'content-length': stats.size,
    });
    createReadStream(file).pipe(response);
  } catch {
    response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'});
    response.end('not found');
  }
}).listen(port, () => {
  console.log(`pdf-probe serving ${root} on http://localhost:${port}`);
});
