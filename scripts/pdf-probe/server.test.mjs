import assert from 'node:assert/strict';
import {execFile as execFileCallback, spawn} from 'node:child_process';
import {createConnection} from 'node:net';
import {request as httpRequest} from 'node:http';
import {before, after, test} from 'node:test';
import {promisify} from 'node:util';
import {setTimeout} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const execFile = promisify(execFileCallback);
const serverPath = fileURLToPath(new URL('./server.mjs', import.meta.url));
const port = 4791;

let child;

before(async () => {
  child = spawn(process.execPath, [serverPath], {
    env: {...process.env, PDF_PROBE_PORT: String(port)},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitReady(port);
});

after(() => {
  child?.kill();
});

test('binds to loopback only by default', async () => {
  const {stdout} = await execFile('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN']);
  assert.match(stdout, new RegExp(`127\\.0\\.0\\.1:${port}`));
  assert.doesNotMatch(stdout, new RegExp(`\\*:${port}`));
});

test('serves only the probe allowlist', async () => {
  const allowed = [
    '/scripts/pdf-probe/index.html',
    '/scripts/pdf-probe/probe.mjs',
    '/scripts/pdf-probe/active-content-probe.html',
    '/scripts/pdf-probe/active-content-probe.mjs',
    '/scripts/pdf-probe/worker-cap-probe.html',
    '/scripts/pdf-probe/worker-cap-probe.mjs',
    '/packages/react/dist/pdfWorkerRenderer.js',
    '/packages/react/dist/pdfWorker.js',
    '/packages/pdfium-wasm/js/index.mjs',
    '/packages/pdfium-wasm/pkg/pdfium_wasm_bg.wasm',
    '/packages/pdfium-wasm/vendor/pdfium/pdfium.wasm',
    '/packages/pdfium-wasm/test-fixtures/generated/text-report-en.pdf',
    '/node_modules/pako/dist/pako_inflate.js',
  ];
  const forbidden = [
    '/',
    '/package.json',
    '/README.md',
    '/.git/HEAD',
    '/.superpowers/sdd/2026-12-09-pdfium-wasm-spike/progress.md',
    '/scripts/pdf-probe/server.mjs',
    '/scripts/pdf-probe/playwright.config.ts',
    '/packages/pdfium-wasm/package.json',
    '/packages/pdfium-wasm/node_modules/pako/package.json',
  ];

  for (const path of allowed) {
    const response = await httpGet(path);
    assert.equal(response.status, 200, `${path} should be served`);
  }
  for (const path of forbidden) {
    const response = await httpGet(path);
    assert.equal(response.status, 404, `${path} should not be served`);
  }
});

test('rewrites only the pako module specifier for unbundled workers', async () => {
  const resource = await httpGet('/packages/pdfium-wasm/js/resource-limits.mjs');
  assert.equal(resource.status, 200);
  assert.doesNotMatch(resource.body, /from 'pako'/);
  assert.match(
    resource.body,
    /from '\/node_modules\/pako\/dist\/pako_inflate\.js'/,
  );
  const pako = await httpGet('/node_modules/pako/dist/pako_inflate.js');
  assert.equal(pako.status, 200);
  assert.match(pako.body, /^const module = \{exports: \{\}\};/);
  assert.match(pako.body, /export default module\.exports;/);
});

test('rejects dot-segment escapes', async () => {
  const paths = [
    '/scripts/pdf-probe/%2e%2e/%2e%2e/package.json',
    '/packages/pdfium-wasm/js/%2e%2e/%2e%2e/package.json',
  ];
  for (const path of paths) {
    const response = await httpGet(path);
    assert.equal(response.status, 404, `${path} should be rejected`);
  }
});

test('allows only GET and HEAD', async () => {
  const head = await httpGet('/scripts/pdf-probe/index.html', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, '');

  const post = await httpGet('/scripts/pdf-probe/index.html', 'POST');
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');

  const options = await httpGet('/scripts/pdf-probe/index.html', 'OPTIONS');
  assert.equal(options.status, 405);
});

async function waitReady(port) {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await tryConnect(port);
      return;
    } catch {
      await setTimeout(50);
    }
  }
  throw new Error(`server did not become ready on 127.0.0.1:${port}`);
}

function tryConnect(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({host: '127.0.0.1', port});
    socket.once('connect', () => {
      socket.end();
      resolve();
    });
    socket.once('error', reject);
  });
}

function httpGet(path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = httpRequest({host: '127.0.0.1', port, path, method}, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        resolve({status: response.statusCode, headers: response.headers, body});
      });
    });
    request.once('error', reject);
    request.end();
  });
}
