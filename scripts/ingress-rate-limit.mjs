#!/usr/bin/env node
/**
 * Ingress rate-limit independence proof (review I6).
 *
 * The per-instance limiter keys its token buckets on X-Forwarded-For's
 * first value, falling back to the socket address. Before the shipped
 * ingress set the header, every proxied client shared ONE bucket —
 * HAProxy's own address — so the limiter throttled the aggregate, not
 * the abuser, and one brute-forcing client could lock everyone out.
 *
 * This harness boots the REAL stack plus the SHIPPED ingress config
 * (deploy/haproxy/haproxy.cfg, derived with only the documented
 * address/cert substitutions — the same derivation the security harness
 * uses) and proves, through the actual ingress bytes:
 *
 *   1. a single unauthenticated client hammering /api through the ingress
 *      is limited (429) — the limiter is reachable through the proxy;
 *   2. a SECOND client, making its first request while the first is
 *      actively exhausting its budget, is NOT limited — independent
 *      buckets per real client address. If the ingress did not write
 *      X-Forwarded-For, both clients would key on the proxy's address
 *      and the second client would inherit the first's exhausted bucket;
 *   3. the header is a TRUSTED REPLACEMENT: both clients send the SAME
 *      spoofed X-Forwarded-For on every request, so if the ingress
 *      forwarded client-supplied values they would share one (spoofed)
 *      bucket and the second client would be limited. It is not.
 *
 * The two clients are separate containers on the stack network (distinct
 * source addresses); no valid token is needed — unauthenticated requests
 * answer 401, and the limiter's 401 penalty (24 extra tokens) is what
 * exhausts a bucket fast.
 *
 * Exit codes: 0 pass, 1 assertion failure (logs dumped), 3 environment
 * cannot run the proof (docker/curl/openssl missing, ports held).
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {allocateFreePorts} from './lib/free-ports.mjs';
import {writeAuthOverride} from './lib/harness-auth.mjs';
import {createTokenIssuer} from './lib/token-issuer.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const COMPOSE_PROJECT = 'flowdoc-ingress';
const MULTI_FILE = 'docker-compose.multi.yml';
const SHIPPED_INGRESS_CONFIG = path.join(ROOT, 'deploy', 'haproxy', 'haproxy.cfg');

// All host-facing ports are allocated per run; the clients run INSIDE the
// network and dial the ingress container's own 443, so no fixed host port is
// assumed. The three API ports are only for host-side readiness probes.
let hostPorts = [];
let instanceReady = [];
let authFile = null;
let issuer = null;

const READY_TIMEOUT_MS = 300_000;
const LIMITED_TIMEOUT_S = 120; // per-client curl loop budget

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
let tmpDir = null;
let stackUp = false;
let passed = 0;

function log(line) {
  console.log(line);
}

function ok(line) {
  passed += 1;
  log(`ok - ${line}`);
}

function fail(message) {
  log(`FAIL - ${message}`);
  throw new Error(message);
}

function assert(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function runCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd: ROOT, ...options});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      resolve({code: code ?? -1, signal, stdout, stderr});
    });
  });
}

async function runCaptureOk(command, args, options = {}) {
  const result = await runCapture(command, args, options);
  if (result.code !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} exited ${result.code}: ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

function composeArgs(args) {
  return [
    'compose', '-p', COMPOSE_PROJECT,
    '-f', MULTI_FILE,
    '-f', path.join(tmpDir, 'override.yml'),
    '-f', authFile,
    ...args,
  ];
}

function composeInherit(args) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', composeArgs(args), {cwd: ROOT, stdio: 'inherit'});
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`docker compose ${args.join(' ')} exited ${code ?? signal}`));
    });
  });
}

async function containerId(service) {
  const stdout = await runCaptureOk('docker', [
    'compose', '-p', COMPOSE_PROJECT,
    '-f', MULTI_FILE,
    '-f', path.join(tmpDir, 'override.yml'),
    '-f', authFile,
    'ps', '-q', service,
  ]);
  const id = stdout.trim();
  if (id === '') {
    fail(`no container found for service ${service}`);
  }
  return id;
}

/**
 * Runs a shell script inside one of the client containers through the
 * ingress and returns every HTTP status it saw.
 */
async function clientStatuses(client, script, timeoutMs = 90_000) {
  const stdout = await runCaptureOk(
    'docker',
    ['exec', await containerId(client), 'sh', '-c', script],
    {timeout: timeoutMs},
  );
  return stdout
    .split('\n')
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((code) => Number.isInteger(code));
}

// The unauthenticated hammer loop: every request presents an INVALID
// bearer, which the JWT-only verifier answers 401, and each 401 costs 1
// token plus the limiter's 24-token penalty — so a fresh 600-token bucket
// exhausts in ~25 requests on one instance; through the round-robin
// ingress all three instances' buckets for the client drain within ~75
// requests. A missing header is avoided so the proof exercises the same
// credential-failure path on every instance. The spoofed X-Forwarded-For
// rides every request: with a TRUSTED header it must change nothing; with
// a naive passthrough it would give both clients the same bucket.
const HAMMER = (count) =>
  `for i in $(seq 1 ${count}); do ` +
  `curl -sk -o /dev/null -w '%{http_code}\\n' -H 'Authorization: Bearer not-a-real-token' ` +
  `-H 'X-Forwarded-For: 203.0.113.9' https://ingress:443/api/documents; ` +
  `done`;

const PROBE_COUNT = 10;
const PROBE = (count = PROBE_COUNT) =>
  `for i in $(seq 1 ${count}); do ` +
  `curl -sk -o /dev/null -w '%{http_code}\\n' -H 'Authorization: Bearer not-a-real-token' ` +
  `-H 'X-Forwarded-For: 203.0.113.9' https://ingress:443/api/documents; ` +
  `done`;

function deriveIngressConfig() {
  const shipped = readFileSync(SHIPPED_INGRESS_CONFIG, 'utf8');
  // Exactly the substitutions documented in the config header (the same
  // two the security harness makes): example VM addresses -> compose
  // service names, production cert path -> the drill's generated bundle.
  const derived = shipped
    .replaceAll('10.20.30.11', 'server-1')
    .replaceAll('10.20.30.12', 'server-2')
    .replaceAll('10.20.30.13', 'server-3')
    .replaceAll('/etc/haproxy/certs/flowdoc.pem', '/usr/local/etc/haproxy/certs/flowdoc.pem');
  for (const fragment of [
    // The two directives under review: without them this proof fails.
    'http-request del-header X-Forwarded-For',
    'option forwardfor',
  ]) {
    if (!derived.includes(fragment)) {
      fail(`shipped ingress config lost the required fragment: ${fragment}`);
    }
  }
  return derived;
}

async function generateIngressCert() {
  const keyPath = path.join(tmpDir, 'ingress-key.pem');
  const certPath = path.join(tmpDir, 'ingress-cert.pem');
  const bundlePath = path.join(tmpDir, 'flowdoc.pem');
  const base = [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=flowdoc-ingress-ratelimit',
  ];
  try {
    await runCapture('openssl', [...base, '-addext', 'subjectAltName=DNS:ingress,IP:127.0.0.1']);
  } catch {
    await runCapture('openssl', base);
  }
  writeFileSync(bundlePath, Buffer.concat([readFileSync(certPath), readFileSync(keyPath)]));
}

async function writeOverride() {
  await generateIngressCert();
  writeFileSync(path.join(tmpDir, 'haproxy.cfg'), deriveIngressConfig());
  const override = `# Runtime-generated by scripts/ingress-rate-limit.mjs — never commit.
services:
  ingress:
    image: haproxy:3.5-alpine
    depends_on:
      - server-1
      - server-2
      - server-3
    volumes:
      - ${path.join(tmpDir, 'haproxy.cfg')}:/usr/local/etc/haproxy/haproxy.cfg:ro
      - ${path.join(tmpDir, 'flowdoc.pem')}:/usr/local/etc/haproxy/certs/flowdoc.pem:ro
      - type: tmpfs
        target: /var/run/haproxy
        tmpfs:
          mode: 0777
    ports:
      - "127.0.0.1:${hostPorts[3]}:80"
      - "127.0.0.1:${hostPorts[4]}:443"
      - "127.0.0.1:${hostPorts[5]}:444"
  server-1:
    ports: !override
      - "127.0.0.1:${hostPorts[0]}:3000"
  server-2:
    ports: !override
      - "127.0.0.1:${hostPorts[1]}:3000"
  server-3:
    ports: !override
      - "127.0.0.1:${hostPorts[2]}:3000"
  client-a:
    image: curlimages/curl:8.11.1
    entrypoint: ["sh", "-c", "sleep 900"]
    depends_on:
      - ingress
  client-b:
    image: curlimages/curl:8.11.1
    entrypoint: ["sh", "-c", "sleep 900"]
    depends_on:
      - ingress
`;
  writeFileSync(path.join(tmpDir, 'override.yml'), override);
}

async function preflight() {
  const missing = [];
  for (const tool of ['docker', 'curl', 'openssl']) {
    const result = await runCapture('sh', ['-c', `command -v ${tool}`]);
    if (result.code !== 0) {
      missing.push(tool);
    }
  }
  if (missing.length > 0) {
    fail(`required tool(s) missing on this host: ${missing.join(', ')}`);
  }
  const net = await import('node:net');
  const busy = [];
  await Promise.all(
    hostPorts.map(
      (port) =>
        new Promise((resolve) => {
          const socket = net.connect({host: '127.0.0.1', port});
          const done = (held) => {
            socket.destroy();
            if (held) {
              busy.push(port);
            }
            resolve();
          };
          socket.setTimeout(500, () => done(false));
          socket.on('connect', () => done(true));
          socket.on('error', () => done(false));
        }),
    ),
  );
  if (busy.length > 0) {
    fail(`host port(s) ${busy.join(', ')} already in use — stop the other stacks first`);
  }
}

async function waitForReady() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (const url of instanceReady) {
    for (;;) {
      if (Date.now() > deadline) {
        fail(`instance readiness timed out: ${url}`);
      }
      const result = await runCapture('curl', ['-fsS', '-o', '/dev/null', '-w', '%{http_code}', url]);
      if (result.code === 0 && result.stdout === '200') {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

async function main() {
  log(`# ingress rate-limit proof ${runId}`);
  hostPorts = await allocateFreePorts(6);
  instanceReady = hostPorts.slice(0, 3).map((port) => `http://127.0.0.1:${port}/api/ready`);
  await preflight();
  tmpDir = mkdtempSync(path.join(os.tmpdir(), 'flowdoc-ingress-'));
  issuer = await createTokenIssuer({audience: 'flowdoc-ingress'});
  authFile = writeAuthOverride(path.join(tmpDir, 'auth.yml'), issuer);
  await writeOverride();
  log(`# stack: docker compose project "${COMPOSE_PROJECT}" (multi + shipped ingress + two client containers)`);
  try {
    await composeInherit(['down', '-v', '--remove-orphans']);
  } catch {
    // Nothing was running.
  }
  await composeInherit(['up', '-d', '--build', '--wait', '--wait-timeout', '600']);
  stackUp = true;

  // The shipped config must parse under the exact image that runs it.
  await runCaptureOk('docker', [
    'compose', '-p', COMPOSE_PROJECT, '-f', MULTI_FILE, '-f', path.join(tmpDir, 'override.yml'),
    'run', '--rm', '--no-deps', 'ingress', 'haproxy', '-c', '-f', '/usr/local/etc/haproxy/haproxy.cfg',
  ]);
  ok('the shipped (derived) ingress config validates under haproxy 3.5');
  await waitForReady();
  ok('all three instances ready behind the ingress');

  try {
    // ------------------------------------------------------------------
    // 1. A single client is limited through the ingress.
    // ------------------------------------------------------------------
    const statusesA = await clientStatuses('client-a', HAMMER(150));
    const limitedA = statusesA.filter((code) => code === 429);
    assert(
      limitedA.length > 0,
      `client-a was never limited through the ingress (statuses seen: ${JSON.stringify(statusesA.slice(-10))})`,
    );
    const first429A = statusesA.indexOf(429) + 1;
    ok(
      `client-a exhausted its per-client budget: first 429 after ${first429A} requests ` +
        `(${limitedA.length} of ${statusesA.length} limited)`,
    );

    // ------------------------------------------------------------------
    // 2 + 3. While client-a keeps its budget exhausted ACROSS ALL
    // INSTANCES (the background loop keeps every instance's bucket for
    // client-a drained at well above the refill rate), client-b fires a
    // ten-request burst. With independent per-client buckets the burst
    // costs client-b at most 10 + 10*24 = 250 of its fresh 600 tokens —
    // ZERO of the ten may be limited. If the ingress did not write
    // X-Forwarded-For, both clients would key on the proxy's single
    // address: the shared bucket is being drained at several times the
    // refill rate, so the burst would come back overwhelmingly 429.
    // ------------------------------------------------------------------
    const background = runCapture('docker', [
      'exec', await containerId('client-a'), 'sh', '-c', HAMMER(600),
    ]);
    // Let the loop drain every round-robin backend's bucket for client-a.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const probeB = await clientStatuses('client-b', PROBE());
    const backgroundResult = await background;
    assert(backgroundResult.code === 0, `client-a background loop failed: ${backgroundResult.stderr}`);

    assert(
      probeB.length === PROBE_COUNT,
      `expected ${PROBE_COUNT} probe statuses, got ${probeB.length}`,
    );
    const limitedInBurst = probeB.filter((code) => code === 429).length;
    assert(
      limitedInBurst === 0,
      `client-b's burst was limited ${limitedInBurst}/${PROBE_COUNT} times ` +
        `(${JSON.stringify(probeB)}) — the clients share a bucket: either the ingress ` +
        `does not set X-Forwarded-For (both key on the proxy address) or it forwards ` +
        `client-supplied values (both key on the spoofed address)`,
    );
    assert(
      probeB.every((code) => code === 401),
      `expected the burst to answer 401 (invalid bearer), saw ${JSON.stringify(probeB)}`,
    );
    ok(
      `client-b's 10-request burst was not limited while client-a was actively ` +
        `exhausted (all 401) — independent per-client buckets`,
    );
    ok('the forwarded-for header is a trusted replacement: identical spoofed X-Forwarded-For values did not merge the buckets');

    // ------------------------------------------------------------------
    // Negative control: client-b exhausts its OWN budget now.
    // ------------------------------------------------------------------
    const statusesB = await clientStatuses('client-b', HAMMER(150));
    const limitedB = statusesB.filter((code) => code === 429);
    assert(limitedB.length > 0, `client-b was never limited on its own (${JSON.stringify(statusesB.slice(-10))})`);
    ok(`client-b exhausts its own budget the same way (first 429 after ${statusesB.indexOf(429) + 1} requests)`);

    ok(`ingress-rate-limit: PASS (${passed} checks)`);
  } finally {
    if (stackUp) {
      try {
        await composeInherit(['down', '-v', '--remove-orphans']);
      } catch {
        // Best effort: never mask the test result with a teardown failure.
      }
    }
    issuer?.cleanup();
  }
}

main().catch((error) => {
  console.error(`ingress rate-limit proof failed: ${error instanceof Error ? error.stack : String(error)}`);
  process.exitCode = 1;
});
