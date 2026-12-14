import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createConnection} from 'node:net';
import {request as httpRequest} from 'node:http';
import {after, before, test} from 'node:test';
import {setTimeout} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const serverPath = fileURLToPath(new URL('./serve.mjs', import.meta.url));
const port = 8319;
let child;
let stdout = '';

before(async () => {
  child = spawn(process.execPath, [serverPath, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  await waitReady();
});

after(() => {
  child?.kill();
});

test('binds to all interfaces and prints usable URLs', () => {
  assert.match(stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}/scripts/ipad-probe/index\\.html`));
  assert.match(stdout, /LAN/);
});

test('serves the probe, built facade, engine, and showcase from the repo root', async () => {
  for (const path of [
    '/scripts/ipad-probe/index.html',
    '/scripts/ipad-probe/probe-worker.mjs',
    '/packages/pdfium-wasm/js/index.mjs',
    '/packages/pdfium-wasm/pkg/pdfium_wasm.js',
    '/packages/pdfium-wasm/pkg/pdfium_wasm_bg.wasm',
    '/packages/pdfium-wasm/vendor/pdfium/pdfium.wasm',
    '/apps/flowdoc-app/web/public/showcase.pdf',
  ]) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers['cache-control'], 'no-store', path);
    assert.equal(response.headers['cross-origin-opener-policy'], undefined, path);
    assert.equal(response.headers['cross-origin-embedder-policy'], undefined, path);
  }
});

test('rejects traversal and encoded traversal', async () => {
  for (const path of [
    '/scripts/ipad-probe/%2e%2e/%2e%2e/package.json',
    '/scripts/ipad-probe/%252e%252e/%252e%252e/package.json',
    '/scripts/ipad-probe/..%2f..%2fpackage.json',
    '/scripts/ipad-probe/%2e%2e%5c%2e%2e%5cpackage.json',
    '/scripts/ipad-probe/%00',
  ]) {
    const response = await request(path);
    assert.equal(response.status, 403, path);
  }
});

test('allows only GET and HEAD', async () => {
  const head = await request('/scripts/ipad-probe/index.html', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');

  const post = await request('/scripts/ipad-probe/index.html', 'POST');
  assert.equal(post.status, 405);
});

async function waitReady() {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const socket = createConnection({host: '127.0.0.1', port});
        socket.once('connect', () => { socket.end(); resolve(); });
        socket.once('error', reject);
      });
      return;
    } catch {
      await setTimeout(50);
    }
  }
  throw new Error(`server did not become ready: ${stdout}`);
}

function request(path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = httpRequest({host: '127.0.0.1', port, path, method}, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body,
      }));
    });
    req.once('error', reject);
    req.end();
  });
}
