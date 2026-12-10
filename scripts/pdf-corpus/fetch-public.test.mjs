#!/usr/bin/env node
// Tests for the Tier 2 public-fixture fetcher: pinned SHA-256 verification,
// all-or-nothing writes, and the shipped source manifest.
//
//   node --test scripts/pdf-corpus/fetch-public.test.mjs
//
// The tests are hermetic: a loopback HTTP server serves bytes, so no network is
// required and nothing outside a temp directory is touched.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FETCHER = join(HERE, 'fetch-public.mjs');
const MANIFEST = join(HERE, 'public-sources.json');

const PDF = Buffer.from('%PDF-1.7\n% corpus fixture\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const HTML = Buffer.from('<!doctype html><html><body>not a pdf</body></html>');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function serve(routes) {
  const server = createServer((request, response) => {
    const route = routes[request.url];
    if (!route) {
      response.writeHead(404, {'content-type': 'text/plain'});
      response.end('not found');
      return;
    }
    response.writeHead(200, {'content-type': route.type ?? 'application/pdf'});
    response.end(route.body);
  });
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      resolveServer({server, origin: `http://127.0.0.1:${port}`});
    });
  });
}

function source(overrides = {}) {
  return {
    id: 'fixture',
    url: 'http://127.0.0.1/0/fixture.pdf',
    file: 'fixture.pdf',
    sha256: sha256(PDF),
    license: 'test-only',
    retrievedAt: '2026-12-09',
    ...overrides,
  };
}

function workspace(t, sources, {directory = 'out'} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fetch-public-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const manifestPath = join(dir, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({directory, sources}, null, 2));
  return {dir, manifestPath, outDir: join(dir, 'out')};
}

function run(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [FETCHER, ...args], {cwd: ROOT});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => resolveRun({status, stdout, stderr}));
  });
}

function leftovers(dir) {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

test('refuses a source whose SHA-256 does not match and writes nothing', async (t) => {
  const {origin, server} = await serve({'/fixture.pdf': {body: PDF}});
  t.after(() => new Promise((done) => server.close(done)));
  const {manifestPath, outDir} = workspace(t, [
    source({url: `${origin}/fixture.pdf`, sha256: '0'.repeat(64)}),
  ]);

  const result = await run(['--manifest', manifestPath, '--out', outDir]);

  assert.notEqual(result.status, 0, `expected non-zero exit\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert.deepEqual(leftovers(outDir), [], 'a rejected source must not leave a file behind');
});

test('writes a source whose SHA-256 matches', async (t) => {
  const {origin, server} = await serve({'/fixture.pdf': {body: PDF}});
  t.after(() => new Promise((done) => server.close(done)));
  const {manifestPath, outDir} = workspace(t, [source({url: `${origin}/fixture.pdf`})]);

  const result = await run(['--manifest', manifestPath, '--out', outDir]);

  assert.equal(result.status, 0, `expected success\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.deepEqual(readFileSync(join(outDir, 'fixture.pdf')), PDF);
});

test('writes nothing when any source in the run fails verification', async (t) => {
  const {origin, server} = await serve({
    '/good.pdf': {body: PDF},
    '/bad.pdf': {body: PDF},
  });
  t.after(() => new Promise((done) => server.close(done)));
  const {manifestPath, outDir} = workspace(t, [
    source({id: 'good', url: `${origin}/good.pdf`, file: 'good.pdf'}),
    source({id: 'bad', url: `${origin}/bad.pdf`, file: 'bad.pdf', sha256: 'f'.repeat(64)}),
  ]);

  const result = await run(['--manifest', manifestPath, '--out', outDir]);

  assert.notEqual(result.status, 0, `expected non-zero exit\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.deepEqual(leftovers(outDir), [], 'a failed run must not commit the sources that did verify');
});

test('refuses a response that is not a PDF', async (t) => {
  const {origin, server} = await serve({'/fixture.pdf': {body: HTML, type: 'text/html'}});
  t.after(() => new Promise((done) => server.close(done)));
  const {manifestPath, outDir} = workspace(t, [
    source({url: `${origin}/fixture.pdf`, sha256: sha256(HTML)}),
  ]);

  const result = await run(['--manifest', manifestPath, '--out', outDir]);

  assert.notEqual(result.status, 0, `expected non-zero exit\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /not a PDF/);
  assert.deepEqual(leftovers(outDir), []);
});

test('refuses a missing (HTTP 404) source', async (t) => {
  const {origin, server} = await serve({});
  t.after(() => new Promise((done) => server.close(done)));
  const {manifestPath, outDir} = workspace(t, [source({url: `${origin}/missing.pdf`})]);

  const result = await run(['--manifest', manifestPath, '--out', outDir]);

  assert.notEqual(result.status, 0, `expected non-zero exit\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /HTTP 404/);
  assert.deepEqual(leftovers(outDir), []);
});

test('ships five distinct, permissively licensed public sources', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  assert.ok(Array.isArray(manifest.sources));
  assert.equal(manifest.sources.length, 5);
  assert.match(manifest.directory, /^packages\/pdfium-wasm\/test-fixtures\/public$/);
  assert.equal(new Set(manifest.sources.map((s) => s.id)).size, 5);
  assert.equal(new Set(manifest.sources.map((s) => s.file)).size, 5);
  for (const entry of manifest.sources) {
    assert.match(entry.url, /^https:\/\//, `${entry.id}: URL must be https`);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${entry.id}: sha256 must be 64 lowercase hex digits`);
    assert.ok(entry.license?.trim(), `${entry.id}: license is required`);
    assert.ok(entry.retrievedAt, `${entry.id}: retrievedAt is required`);
    assert.match(entry.file, /^[a-z0-9][a-z0-9.-]*\.pdf$/, `${entry.id}: file must be a plain PDF name`);
  }
  const hosts = manifest.sources.map((s) => new URL(s.url).hostname);
  for (const required of ['govinfo.gov', 'sec.gov', 'irs.gov', 'worldbank.org', 'un.org']) {
    assert.ok(hosts.some((host) => host.endsWith(required)), `missing ${required} source`);
  }
});

test('recorded provenance mirrors the pinned public sources', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  const provenance = JSON.parse(readFileSync(join(HERE, 'provenance.json'), 'utf8'));
  const entries = provenance.publicFixtures;
  assert.ok(Array.isArray(entries), 'provenance.json must record publicFixtures');
  assert.equal(entries.length, manifest.sources.length);
  for (const source of manifest.sources) {
    const entry = entries.find((candidate) => candidate.id === source.id);
    assert.ok(entry, `${source.id}: missing from provenance.json (rerun fetch-public.mjs)`);
    assert.equal(entry.sha256, source.sha256, `${source.id}: pinned hash drift`);
    assert.equal(entry.license, source.license, `${source.id}: license drift`);
    assert.equal(entry.path, `${manifest.directory}/${source.file}`, `${source.id}: path drift`);
    assert.ok(entry.source.includes(source.url), `${source.id}: source must cite the pinned URL`);
  }
});

