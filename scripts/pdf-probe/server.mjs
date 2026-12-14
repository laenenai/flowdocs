#!/usr/bin/env node
// Static file server for the PDF worker rendering probe, rooted at the
// repository root so the pdfium-wasm package entry resolves its relative
// pkg/ and vendor/ URLs (and the test fixtures) as production hosting will.
//
// Security contract:
//   * Binds to 127.0.0.1 by default. Set PDF_PROBE_HOST explicitly to expose
//     it on another interface (for example, on a LAN for a manual iPad run).
//   * Serves the two probe pages/modules, packages/react/dist/** (the real
//     production worker bundle), packages/pdfium-wasm/{js,pkg,vendor,
//     test-fixtures}/**, and one pako inflate artifact through an ESM adapter.
//     Nothing else in the
//     repository is reachable. The resource-limits module's bare pako specifier
//     is mapped to that artifact, as the production bundler resolves it.
//   * Rejects dot-segment escapes before resolving, and rechecks the realpath
//     against the same allowlist so a symlink cannot escape.
//   * Accepts GET and HEAD only.
//   * Destroys the response if a mid-read stream error occurs.
//
// Playwright's webServer (scripts/pdf-probe/playwright.config.ts) starts it
// before the probe specs run. This committed server is HTTP-only; a real iPad
// run needs separate HTTPS hosting (a tunnel or a self-signed certificate)
// because Web Crypto requires a secure context.
import {createReadStream} from 'node:fs';
import {readFile, stat, realpath} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, join, relative, resolve, sep} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const realRoot = await realpath(root);
const port = Number(process.env.PDF_PROBE_PORT) || 4719;
const host = process.env.PDF_PROBE_HOST || '127.0.0.1';

const ALLOWED_PREFIXES = [
  '/scripts/pdf-probe/index.html',
  '/scripts/pdf-probe/probe.mjs',
  '/scripts/pdf-probe/active-content-probe.html',
  '/scripts/pdf-probe/active-content-probe.mjs',
  '/scripts/pdf-probe/positive-control.html',
  '/scripts/pdf-probe/worker-cap-probe.html',
  '/scripts/pdf-probe/worker-cap-probe.mjs',
  '/packages/react/dist/',
  '/packages/pdfium-wasm/js/',
  '/packages/pdfium-wasm/pkg/',
  '/packages/pdfium-wasm/vendor/',
  '/packages/pdfium-wasm/test-fixtures/',
  '/node_modules/pako/dist/pako_inflate.js',
];
const RESOURCE_LIMITS_URL = '/packages/pdfium-wasm/js/resource-limits.mjs';
const PAKO_ESM_URL = '/node_modules/pako/dist/pako_inflate.js';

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
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, {
        allow: 'GET, HEAD',
        'content-type': 'text/plain; charset=utf-8',
      });
      response.end('method not allowed');
      return;
    }

    const {pathname} = new URL(request.url, 'http://localhost');
    const decodedPath = decodeURIComponent(pathname);
    const segments = decodedPath.split('/').filter(Boolean);

    // Reject dot-segments before any filesystem resolution.
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      notFound(response);
      return;
    }

    if (!isAllowed(decodedPath)) {
      notFound(response);
      return;
    }

    const file = resolve(join(root, decodedPath));
    const realFile = await realpath(file);
    const resolvedPath = '/' + relative(realRoot, realFile);

    // A symlink inside an allowed directory must still resolve inside the
    // same allowlist; otherwise it is treated as an escape attempt.
    if (!isAllowed(resolvedPath)) {
      notFound(response);
      return;
    }

    const stats = await stat(realFile);
    if (!stats.isFile()) {
      notFound(response);
      return;
    }

    if (decodedPath === PAKO_ESM_URL) {
      const commonJs = await readFile(realFile, 'utf8');
      const esm = 'const module = {exports: {}};\n' +
        'const exports = module.exports;\n' +
        `${commonJs}\nexport default module.exports;\n`;
      response.writeHead(200, {
        'content-type': CONTENT_TYPES['.js'],
        'content-length': Buffer.byteLength(esm),
      });
      response.end(request.method === 'HEAD' ? undefined : esm);
      return;
    }

    if (decodedPath === RESOURCE_LIMITS_URL) {
      const original = await readFile(realFile, 'utf8');
      const rewritten = original.replace("from 'pako';", `from '${PAKO_ESM_URL}';`);
      if (rewritten === original) throw new Error('pako module specifier not found');
      response.writeHead(200, {
        'content-type': CONTENT_TYPES['.mjs'],
        'content-length': Buffer.byteLength(rewritten),
      });
      response.end(request.method === 'HEAD' ? undefined : rewritten);
      return;
    }

    response.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(realFile).toLowerCase()] ?? 'application/octet-stream',
      'content-length': stats.size,
    });

    if (request.method === 'HEAD') {
      response.end();
      return;
    }

    // pipeline() propagates mid-read errors and destroys the response.
    await pipeline(createReadStream(realFile), response);
  } catch {
    if (!response.headersSent) {
      notFound(response);
    } else {
      response.destroy();
    }
  }
}).listen(port, host, () => {
  console.log(`pdf-probe serving ${root} on http://${host}:${port}`);
});

function isAllowed(path) {
  return ALLOWED_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix));
}

function notFound(response) {
  response.writeHead(404, {'content-type': 'text/plain; charset=utf-8'});
  response.end('not found');
}
