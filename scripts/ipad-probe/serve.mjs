#!/usr/bin/env node
// Dependency-free, HTTP-only LAN server for the physical iPad/iOS PDF probe.
// Run from any directory; all URLs are rooted at this repository. No COOP/COEP
// headers are emitted, so Safari can instantiate the ordinary same-origin WASM.
import {createReadStream} from 'node:fs';
import {readFile, realpath, stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {networkInterfaces} from 'node:os';
import {extname, isAbsolute, join, relative, resolve} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const realRoot = await realpath(root);
const port = readPort(process.argv.slice(2));
const resourceLimitsUrl = '/packages/pdfium-wasm/js/resource-limits.mjs';
const pakoUrl = '/node_modules/pako/dist/pako_inflate.js';
const types = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
};

const server = createServer(async (request, response) => {
  response.setHeader('cache-control', 'no-store');
  response.setHeader('pragma', 'no-cache');
  response.setHeader('expires', '0');
  response.setHeader('x-content-type-options', 'nosniff');
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, {allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8'});
      response.end('method not allowed');
      return;
    }

    const pathname = safePathname(request.url ?? '/');
    if (pathname === '/') {
      response.writeHead(302, {location: '/scripts/ipad-probe/index.html'});
      response.end();
      return;
    }
    // Never expose dotfiles, VCS metadata, local plans, or credentials by LAN.
    if (pathname.split('/').some((segment) => segment.startsWith('.'))) {
      fail(response, 403, 'forbidden');
      return;
    }

    const file = resolve(join(root, pathname));
    const realFile = await realpath(file);
    const fromRoot = relative(realRoot, realFile);
    if (fromRoot === '..' || fromRoot.startsWith(`../`) || isAbsolute(fromRoot)) {
      fail(response, 403, 'path traversal refused');
      return;
    }
    const info = await stat(realFile);
    if (!info.isFile()) {
      fail(response, 404, 'not found');
      return;
    }

    if (pathname === resourceLimitsUrl || pathname === pakoUrl) {
      const original = await readFile(realFile, 'utf8');
      const body = pathname === pakoUrl
        ? `const module = {exports: {}};\nconst exports = module.exports;\n${original}\nexport default module.exports;\n`
        : original.replace("from 'pako';", `from '${pakoUrl}';`);
      response.writeHead(200, {
        'content-type': types['.mjs'],
        'content-length': Buffer.byteLength(body),
      });
      response.end(request.method === 'HEAD' ? undefined : body);
      return;
    }

    response.writeHead(200, {
      'content-type': types[extname(realFile).toLowerCase()] ?? 'application/octet-stream',
      'content-length': info.size,
    });
    if (request.method === 'HEAD') {
      response.end();
      return;
    }
    await pipeline(createReadStream(realFile), response);
  } catch (error) {
    if (response.headersSent) {
      response.destroy();
      return;
    }
    const status = error?.code === 'PATH_TRAVERSAL' ? 403 : 404;
    fail(response, status, status === 403 ? 'path traversal refused' : 'not found');
  }
});

server.listen(port, '0.0.0.0', () => {
  const actualPort = server.address().port;
  const path = '/scripts/ipad-probe/index.html';
  console.log(`iPad PDF probe serving ${root}`);
  console.log(`Local: http://127.0.0.1:${actualPort}${path}`);
  const addresses = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.'))
    .map((entry) => entry.address);
  if (addresses.length === 0) {
    console.log('LAN: no non-loopback IPv4 address found');
  } else {
    for (const address of addresses) console.log(`LAN: http://${address}:${actualPort}${path}`);
  }
});

function readPort(args) {
  let value = 8099;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port') value = Number(args[++i]);
    else if (args[i]?.startsWith('--port=')) value = Number(args[i].slice('--port='.length));
    else throw new Error(`unknown argument: ${args[i]}`);
  }
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error('--port must be an integer from 0 to 65535');
  }
  return value;
}

function safePathname(requestTarget) {
  const rawPath = requestTarget.split(/[?#]/, 1)[0];
  let inspected = rawPath;
  for (let pass = 0; pass < 3; pass++) {
    let decoded;
    try {
      decoded = decodeURIComponent(inspected);
    } catch {
      throw Object.assign(new Error('invalid URL encoding'), {code: 'PATH_TRAVERSAL'});
    }
    if (
      decoded.includes('\0') || decoded.includes('\\') ||
      decoded.split('/').some((segment) => segment === '.' || segment === '..')
    ) {
      throw Object.assign(new Error('path traversal refused'), {code: 'PATH_TRAVERSAL'});
    }
    inspected = decoded;
  }
  // URL parsing resolves absolute paths; traversal variants were rejected above.
  return new URL(rawPath, 'http://localhost').pathname;
}

function fail(response, status, message) {
  response.writeHead(status, {'content-type': 'text/plain; charset=utf-8'});
  response.end(message);
}
