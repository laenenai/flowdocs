#!/usr/bin/env node
/**
 * Multi-instance security proof harness (Task 17).
 *
 * Boots the three-instance FlowDoc stack from docker-compose.multi.yml — with
 * a per-run Ed25519 issuer whose public key is mounted into the containers —
 * and exercises the authorization matrix against two named instances
 * (server-1, server-2). A third instance (server-3) serves cold loads. Every
 * denial is asserted to be IDENTICAL on both instances, and no denied
 * response may leak another document's body.
 *
 * The issuer lets the harness mint every credential the matrix needs: valid
 * tokens (positive controls, so the denials can never pass vacuously) and
 * deliberately bad ones — expired, forged, wrong-audience, and wrong-issuer.
 * This proves the real verification path; the public key is mounted into the
 * containers via AUTH_PUBLIC_KEY_FILE and the private key never leaves the
 * harness. Deliberately bad shapes:
 *
 *   - wrong document  — a `doc`-bound token for document A on room B;
 *   - wrong bucket    — a bucket-scoped token for bucket alpha on a
 *                       document that lives in bucket beta (containment is
 *                       a 404 by design: a token must not probe ids);
 *   - wrong prefix    — a prefix-scoped token whose prefix does not cover
 *                       the document's key (folder boundary);
 *   - wrong role      — viewer/editor tokens attempting owner/write
 *                       capabilities (403), and a read-only collaboration
 *                       connection whose edits the server discards;
 *   - expired token   — correctly signed, `exp` in the past;
 *   - forged token    — correct claims, signed by a different key;
 *   - wrong audience / wrong issuer — correctly signed, wrong `aud`/`iss`;
 *   - replayed token  — see the interpretation note below;
 *   - cross-bucket move — a scoped owner token moving its document into
 *                       another bucket (403) and an editor token attempting
 *                       a move at all (403), plus a service-admin JWT control
 *                       proving moves work, and that a real move really does
 *                       pull the document out of the old token's scope;
 *   - deleted document — a still-validly-signed token replayed after the
 *                       document is deleted must be denied on EVERY
 *                       instance, live rooms on both instances must be
 *                       evicted, and reads must 404;
 *   - rotated document — a synthetic `key-rotated` lifecycle notification
 *                       (pg_notify through the compose Postgres) must evict
 *                       the live rooms on both instances and leave the
 *                       document readable again on reconnect. The shipped
 *                       product has no endpoint that emits `key-rotated`
 *                       yet (see docs/runbooks/key-rotation.md); the drill
 *                       exercises the REAL LISTEN bridge, DEK-cache clear,
 *                       and room eviction a rotation job must trigger.
 *
 * Replay interpretation (recorded honestly): access JWTs are stateless and
 * the server keeps no jti/nonce replay cache, so "replay" cannot mean
 * single-use enforcement. What this harness pins is the security property
 * that matters: re-presenting a credential — one that was just denied, or
 * whose authorization basis was withdrawn (document deleted) — always yields
 * the SAME denial, on both instances, and never a different (weaker)
 * outcome. A valid, unrevoked token presented twice keeps working by design.
 *
 * The public-ingress check boots the SHIPPED ingress config
 * (deploy/haproxy/haproxy.cfg) as a container on the stack network with
 * exactly two substitutions — the example VM addresses become the compose
 * service names, and the production certificate path becomes the harness's
 * generated self-signed bundle (the same stand-in Task 14's live validation
 * used). The in-container backend ports (3000/1234/1235) are the shipped
 * ones, so the deny rules, normalizers, and health checks are exercised
 * verbatim. `/metrics` (and every dot-segment/percent-encoded variant) must
 * answer 403 at the ingress while normal API traffic proxies through and a
 * WebSocket upgrades over the WSS listener; the instance port itself stays
 * reachable because that is the private monitoring path.
 *
 * The harness process sets NODE_TLS_REJECT_UNAUTHORIZED=0 for itself ONLY so
 * its own client (curl -k / the Yjs provider) can accept the drill's
 * self-signed ingress certificate. Production clients verify real
 * certificates; the instances under test are unaffected.
 *
 * The script is itself the test: it starts the stack, prints one `ok` line
 * per proof, always tears the stack down in `finally`, and exits 0 only if
 * every check passed (1 = failed check, 2 = skipped — a skip is never a
 * pass). It needs docker, curl, and openssl on the host.
 */
import {spawn} from 'node:child_process';
import {createPrivateKey, generateKeyPairSync, randomUUID} from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {HocuspocusProvider} from '@hocuspocus/provider';
import {SignJWT} from 'jose';
import * as Y from 'yjs';

import {allocateFreePorts} from './lib/free-ports.mjs';
import {createTokenIssuer} from './lib/token-issuer.mjs';

// The harness's own HTTPS/WSS client must accept the drill's self-signed
// ingress certificate (see the header). Set before the first TLS use.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const COMPOSE_PROJECT = 'flowdoc-sec';
const MULTI_FILE = 'docker-compose.multi.yml';
const SHIPPED_INGRESS_CONFIG = path.join(ROOT, 'deploy', 'haproxy', 'haproxy.cfg');

const AUTH_ISSUER = 'https://flowdoc-security-check.invalid';
const AUTH_AUDIENCE = 'flowdoc-security-check';

// Instance endpoints (published host ports from docker-compose.multi.yml).
const INSTANCES = [
  {name: 'server-1', api: 'http://127.0.0.1:3001', ws: 'ws://127.0.0.1:1234', wsHealth: 'http://127.0.0.1:1235'},
  {name: 'server-2', api: 'http://127.0.0.1:3002', ws: 'ws://127.0.0.1:1236', wsHealth: 'http://127.0.0.1:1237'},
  {name: 'server-3', api: 'http://127.0.0.1:3003', ws: 'ws://127.0.0.1:1238', wsHealth: 'http://127.0.0.1:1239'},
];
const [SERVER_1, SERVER_2, SERVER_3] = INSTANCES;
// The matrix runs against these two; every denial must be identical on both.
const MATRIX_INSTANCES = [SERVER_1, SERVER_2];

let INGRESS_HTTP = 'http://127.0.0.1:8080';
let INGRESS_HTTPS = 'https://127.0.0.1:8443';
let INGRESS_WSS = 'wss://127.0.0.1:8444';

const READY_TIMEOUT_MS = 60_000;
const SYNC_TIMEOUT_MS = 15_000;
const DENIAL_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 15_000;
// Beyond the collaboration store debounce (1s) and the coalescing maximum
// (5s): a discarded read-only edit must never appear in a cold load, and a
// legitimate one always has.
const PERSIST_WINDOW_MS = 6_000;
const ROOM_UNLOAD_DELAY_MS = 2_500;

const SHARED_TEXT = 'security';
let HOST_PORTS = [];

async function allocateStackPorts() {
  HOST_PORTS = await allocateFreePorts(12);
  const [api1, api2, api3, ws1, wsHealth1, ws2, wsHealth2, ws3, wsHealth3, http, https, wss] = HOST_PORTS;
  INSTANCES[0].api = `http://127.0.0.1:${api1}`;
  INSTANCES[0].ws = `ws://127.0.0.1:${ws1}`;
  INSTANCES[0].wsHealth = `http://127.0.0.1:${wsHealth1}`;
  INSTANCES[1].api = `http://127.0.0.1:${api2}`;
  INSTANCES[1].ws = `ws://127.0.0.1:${ws2}`;
  INSTANCES[1].wsHealth = `http://127.0.0.1:${wsHealth2}`;
  INSTANCES[2].api = `http://127.0.0.1:${api3}`;
  INSTANCES[2].ws = `ws://127.0.0.1:${ws3}`;
  INSTANCES[2].wsHealth = `http://127.0.0.1:${wsHealth3}`;
  INGRESS_HTTP = `http://127.0.0.1:${http}`;
  INGRESS_HTTPS = `https://127.0.0.1:${https}`;
  INGRESS_WSS = `wss://127.0.0.1:${wss}`;
}

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
const providers = new Set();
let shuttingDown = false;
let tmpDir = null;
let stackUp = false;

let passed = 0;
const denialBodies = [];
const leakMarkers = [];

class SkipError extends Error {}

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

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: 'inherit',
      ...options,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(' ')} exited with ${
            signal ? `signal ${signal}` : `code ${code}`
          }`,
        ),
      );
    });
  });
}

function runCapture(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(
        new Error(
          `${command} ${args.join(' ')} exited ${code}\n${stderr}${stdout}`,
        ),
      );
    });
  });
}

async function commandExists(command) {
  try {
    await runCapture('sh', ['-c', `command -v ${command}`]);
    return true;
  } catch {
    return false;
  }
}

function composeFiles() {
  return [MULTI_FILE, path.join(tmpDir, 'jwt-compose.override.yml')];
}

function compose(args, options = {}) {
  return run(
    'docker',
    ['compose', '-p', COMPOSE_PROJECT, ...composeFiles().flatMap((file) => ['-f', file]), ...args],
    options,
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, read, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  let lastError;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) {
        return last;
      }
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  const observed = lastError ? String(lastError) : JSON.stringify(last, null, 2);
  throw new Error(`${label} timed out after ${timeoutMs}ms; last: ${observed}`);
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();
  let parsed = null;
  if (body !== '') {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = body;
    }
  }
  return {status: response.status, ok: response.ok, body: parsed, bodyText: body};
}

function auth(token) {
  return {authorization: `Bearer ${token}`};
}

function jsonRequest(method, token, body) {
  const headers = token === null ? {} : auth(token);
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return {
    method,
    headers,
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  };
}

async function api(instance, pathname, options = {}) {
  const {status, ok, body} = await fetchJson(`${instance.api}${pathname}`, options);
  if (!ok) {
    throw new Error(
      `${options.method ?? 'GET'} ${instance.name}${pathname} -> ${status} ${JSON.stringify(body)}`,
    );
  }
  return body;
}

// ---------------------------------------------------------------------------
// Token minting — the harness is the identity provider for the drill.
// ---------------------------------------------------------------------------

// The per-run issuer is the harness's identity provider. Its SPKI PEM is what
// the containers mount (AUTH_PUBLIC_KEY_FILE); the private key stays in the
// issuer temp directory and is loaded only for the extra claim shapes these
// drills need. It never leaves the harness.
const issuer = await createTokenIssuer({
  issuer: AUTH_ISSUER,
  audience: AUTH_AUDIENCE,
});
const publicKeyPem = readFileSync(issuer.publicKeyFile, 'utf8');
// A second, unrelated keypair — the forged-signature source.
const forgedPair = generateKeyPairSync('ed25519');

const signingKey = createPrivateKey(readFileSync(issuer.privateKeyFile));
const forgedSigningKey = forgedPair.privateKey;

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * Signs an access token with exactly the claim shape the server's
 * `toAccessClaims` requires (see auth-jwt.ts / auth-dev.ts).
 */
async function mintToken(claims, options = {}) {
  const now = options.now ?? nowSeconds();
  const {
    audience = AUTH_AUDIENCE,
    issuer = AUTH_ISSUER,
    key = signingKey,
    expiresIn = 900,
  } = options;
  return new SignJWT({
    bucket: claims.bucket,
    color: '#2050c0',
    ...(claims.documentId === undefined ? {} : {doc: claims.documentId}),
    name: claims.name ?? 'Security Check',
    prefix: claims.prefix ?? '',
    role: claims.role,
    ...(claims.service === true ? {service: true} : {}),
    ...(claims.admin === true ? {admin: true} : {}),
  })
    .setProtectedHeader({alg: 'EdDSA', typ: 'JWT'})
    .setSubject(claims.subject ?? `sec-${randomUUID()}`)
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt(now)
    .setNotBefore(now)
    .setExpirationTime(now + expiresIn)
    .sign(key);
}

// ---------------------------------------------------------------------------
// Stack lifecycle
// ---------------------------------------------------------------------------

async function preflightTools() {
  const missing = [];
  for (const tool of ['docker', 'curl', 'openssl']) {
    if (!(await commandExists(tool))) {
      missing.push(tool);
    }
  }
  if (missing.length > 0) {
    throw new SkipError(
      `required tool(s) missing on this host: ${missing.join(', ')} — the ` +
        `ingress and stack checks cannot run without them`,
    );
  }
}

async function preflightPorts() {
  const net = await import('node:net');
  const busy = [];
  await Promise.all(
    HOST_PORTS.map(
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
    fail(
      `host port(s) ${busy.join(', ')} are already in use — another stack ` +
        `(a dev server, a previous harness run, or a chaos run) is holding ` +
        `them; stop it before running the security harness`,
    );
  }
}

function deriveIngressConfig() {
  const shipped = readFileSync(SHIPPED_INGRESS_CONFIG, 'utf8');
  // Exactly the two substitutions documented in the header: example VM
  // addresses -> compose service names, production cert path -> the drill's
  // generated bundle. Backend ports, deny rules, normalizers, and health
  // checks are untouched (asserted below).
  const derived = shipped
    .replaceAll('10.20.30.11', 'server-1')
    .replaceAll('10.20.30.12', 'server-2')
    .replaceAll('10.20.30.13', 'server-3')
    .replaceAll('/etc/haproxy/certs/flowdoc.pem', '/usr/local/etc/haproxy/certs/flowdoc.pem');

  const required = [
    'http-request normalize-uri percent-decode-unreserved',
    'http-request normalize-uri path-strip-dotdot',
    'http-request deny deny_status 403 no-warn if { path -m reg (^|/)\\.\\.?(/|$) }',
    'http-request deny deny_status 403 no-warn if { path -i -m beg /metrics }',
    'server vm-1 server-1:3000 check inter 2s fall 3 rise 2',
    'server vm-1 server-1:1234 check port 1235 inter 2s fall 3 rise 2',
  ];
  for (const fragment of required) {
    if (!derived.includes(fragment)) {
      fail(`derived ingress config lost the shipped fragment: ${fragment}`);
    }
  }
  if (/server vm-\d 10\.20\.30\./.test(derived)) {
    fail('derived ingress config still points a backend at an example VM address');
  }
  return derived;
}

async function generateIngressCert() {
  const keyPath = path.join(tmpDir, 'ingress-key.pem');
  const certPath = path.join(tmpDir, 'ingress-cert.pem');
  const bundlePath = path.join(tmpDir, 'flowdoc.pem');
  const base = [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=flowdoc-security-ingress',
  ];
  try {
    await runCapture('openssl', [...base, '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1']);
  } catch {
    // Older LibreSSL builds lack -addext. Nothing in this drill verifies the
    // certificate (curl -k; the harness's TLS check is disabled for its own
    // client only), so retry without the SAN.
    await runCapture('openssl', base);
  }
  const cert = readFileSync(certPath);
  const key = readFileSync(keyPath);
  writeFileSync(bundlePath, Buffer.concat([cert, key]));
}

async function writeOverrideFiles() {
  writeFileSync(path.join(tmpDir, 'jwt-public.pem'), publicKeyPem);
  writeFileSync(path.join(tmpDir, 'haproxy.cfg'), deriveIngressConfig());
  await generateIngressCert();

  const serverHostPorts = {
    'server-1': { api: HOST_PORTS[0], ws: HOST_PORTS[3], health: HOST_PORTS[4] },
    'server-2': { api: HOST_PORTS[1], ws: HOST_PORTS[5], health: HOST_PORTS[6] },
    'server-3': { api: HOST_PORTS[2], ws: HOST_PORTS[7], health: HOST_PORTS[8] },
  };
  const serverEnv = (name) => {
    const ports = serverHostPorts[name];
    return `
  ${name}:
    environment:
      AUTH_ISSUER: "${AUTH_ISSUER}"
      AUTH_AUDIENCE: "${AUTH_AUDIENCE}"
      AUTH_PUBLIC_KEY_FILE: /secrets/jwt-public.pem
      API_BIND_HOST: "0.0.0.0"
      COLLAB_BIND_HOST: "0.0.0.0"
    ports: !override
      - "127.0.0.1:${ports.api}:3000"
      - "127.0.0.1:${ports.ws}:1234"
      - "127.0.0.1:${ports.health}:1235"
    volumes:
      - ${path.join(tmpDir, 'jwt-public.pem')}:/secrets/jwt-public.pem:ro`;
  };
  const override = `# Runtime-generated by scripts/security-multi-instance.mjs — never commit.
# The app verifies access tokens against this harness's per-run public key;
# bucket/document setup and the cross-bucket move use a service admin JWT.
services:${serverEnv('server-1')}${serverEnv('server-2')}${serverEnv('server-3')}
  ingress:
    image: haproxy:3.5-alpine
    depends_on:
      - server-1
      - server-2
      - server-3
    volumes:
      - ${path.join(tmpDir, 'haproxy.cfg')}:/usr/local/etc/haproxy/haproxy.cfg:ro
      - ${path.join(tmpDir, 'flowdoc.pem')}:/usr/local/etc/haproxy/certs/flowdoc.pem:ro
      # The shipped config declares a stats socket at
      # /var/run/haproxy/admin.sock. The image does not pre-create that
      # runtime directory (on a VM the service unit does —
      # RuntimeDirectory=haproxy), and its non-root user cannot create or
      # chown a socket on a macOS bind mount. A tmpfs inside the Linux VM
      # provides the runtime directory natively, exactly like /run under
      # systemd.
      - type: tmpfs
        target: /var/run/haproxy
        tmpfs:
          mode: 0777
    ports:
      - "127.0.0.1:${HOST_PORTS[9]}:80"
      - "127.0.0.1:${HOST_PORTS[10]}:443"
      - "127.0.0.1:${HOST_PORTS[11]}:444"
`;
  writeFileSync(path.join(tmpDir, 'jwt-compose.override.yml'), override);
}

async function startStack() {
  log(`# security harness run ${runId}`);
  log(`# stack: docker compose project "${COMPOSE_PROJECT}" (multi + jwt override + shipped ingress)`);

  await preflightPorts();

  try {
    await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Nothing was running.
  }

  // Boot everything first: a `compose run --no-deps` container cannot resolve
  // the server service names before they exist on the network, and haproxy
  // -c treats an unresolvable backend as a fatal error. After `up` the
  // backend containers exist, so the shipped-derived config can be checked
  // with the exact image it runs under.
  await compose(['up', '-d', '--build', '--wait', '--wait-timeout', '600']);
  stackUp = true;

  await compose([
    'run', '--rm', '--no-deps', 'ingress',
    'haproxy', '-c', '-f', '/usr/local/etc/haproxy/haproxy.cfg',
  ]);
  ok('shipped ingress config (derived for the drill) passes haproxy -c inside haproxy:3.5-alpine');

  for (const instance of INSTANCES) {
    await Promise.all(
      [`${instance.api}/api/ready`, `${instance.wsHealth}/ws/ready`].map((url) =>
        waitFor(
          `${instance.name} readiness (${url})`,
          () => fetchJson(url),
          ({ok, body}) => ok && body?.ready === true,
          READY_TIMEOUT_MS,
        ),
      ),
    );
  }
  log('# all three instances: ready (api + ws)');

  await waitFor(
    `ingress readiness (${INGRESS_HTTPS}/api/health)`,
    () => fetchJson(`${INGRESS_HTTPS}/api/health`),
    ({ok, body}) => ok && body?.ok === true,
    READY_TIMEOUT_MS,
  );
  log('# ingress: up (shipped config, TLS listeners 443/444, backends healthy)');
}

async function dumpLogs() {
  try {
    await compose(['logs', '--no-color', '--timestamps', '--tail', '300']);
  } catch {
    // Best effort.
  }
}

/**
 * Publishes a `document_lifecycle` notification through the stack's
 * Postgres — the same `pg_notify` the product's publish helper uses — so
 * the drill can drive the `key-rotated` kind, which no shipped endpoint
 * emits yet (see the key-rotation runbook). Delivered to every instance's
 * LISTEN bridge like any application event.
 */
async function pgNotifyLifecycle(payloadJson) {
  await compose(
    [
      'exec', '-T', 'db', 'psql', '-U', 'lexical', '-d', 'lexical',
      '-c', `SELECT pg_notify('document_lifecycle', '${payloadJson}');`,
    ],
    {stdio: 'ignore'},
  );
}

async function teardown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const provider of [...providers]) {
    providers.delete(provider);
    try {
      provider.destroy();
    } catch {
      // Already torn down by its own flow.
    }
  }
  issuer.cleanup();
  if (stackUp || tmpDir) {
    try {
      await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
    } catch {
      // The override file may not exist yet if setup failed before it was
      // written; tear the base project down alone so a crashed run can
      // never leave containers or ports behind.
      try {
        await run(
          'docker',
          ['compose', '-p', COMPOSE_PROJECT, '-f', MULTI_FILE, 'down', '-v', '--remove-orphans'],
          {stdio: 'ignore'},
        );
      } catch {
        // Best effort.
      }
    }
  }
  if (tmpDir) {
    try {
      rmSync(tmpDir, {recursive: true, force: true});
    } catch {
      // Best effort; the dir lives in the OS temp space.
    }
    tmpDir = null;
  }
}

process.once('SIGINT', () => {
  void teardown().finally(() => process.exit(130));
});
process.once('SIGTERM', () => {
  void teardown().finally(() => process.exit(143));
});

// ---------------------------------------------------------------------------
// Collaboration helpers
// ---------------------------------------------------------------------------

function connect(instance, documentId, token) {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: instance.ws,
    name: documentId,
    document: doc,
    ...(token === undefined ? {} : {token}),
  });
  providers.add(provider);
  return {doc, provider};
}

function disconnect({provider}) {
  providers.delete(provider);
  provider.destroy();
}

function sharedText(doc) {
  return doc.getText(SHARED_TEXT).toString();
}

/** Resolves on the first `synced` event with state true (or immediately). */
function waitForSync(provider, timeoutMs = SYNC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (provider.synced) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      provider.off('synced', onSynced);
      reject(new Error('Timed out waiting for the document to sync'));
    }, timeoutMs);
    const onSynced = ({state}) => {
      if (state) {
        clearTimeout(timer);
        provider.off('synced', onSynced);
        resolve();
      }
    };
    provider.on('synced', onSynced);
  });
}

/**
 * One connection attempt, classified. Resolves as soon as the outcome is
 * known: `denied` (authenticationFailed, with the server's reason),
 * `synced` (with the text as served at first sync), `closed` (the room was
 * evicted from under the client), or `timeout`. `served` is the client-side
 * document text at the end of the attempt — for a denied connection it must
 * stay empty, which is the no-leak assertion.
 */
function attemptConnect(instance, documentId, token, timeoutMs = DENIAL_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const {doc, provider} = connect(instance, documentId, token);
    let settled = false;
    const finish = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      provider.off('authenticationFailed', onDenied);
      provider.off('close', onClose);
      provider.off('synced', onSynced);
      const served = sharedText(doc);
      disconnect({provider});
      resolve({...outcome, served});
    };
    const timer = setTimeout(() => finish({outcome: 'timeout'}), timeoutMs);
    const onDenied = ({reason}) => finish({outcome: 'denied', reason: String(reason)});
    const onClose = ({event}) => finish({outcome: 'closed', event});
    const onSynced = ({state}) => {
      if (state) {
        finish({outcome: 'synced'});
      }
    };
    provider.on('authenticationFailed', onDenied);
    provider.on('close', onClose);
    provider.on('synced', onSynced);
  });
}

/** Waits for the room to be evicted from under a live client. */
function waitForClose(provider, label, timeoutMs = CLOSE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.off('close', onClose);
      reject(new Error(`${label}: timed out waiting for the room to close`));
    }, timeoutMs);
    const onClose = ({event}) => {
      clearTimeout(timer);
      provider.off('close', onClose);
      resolve(event);
    };
    provider.on('close', onClose);
  });
}

// ---------------------------------------------------------------------------
// Matrix helpers — every denial must be identical on both instances.
// ---------------------------------------------------------------------------

function recordDenialBody(label, bodyText) {
  denialBodies.push({label, bodyText: String(bodyText)});
}

/**
 * Runs a REST request against BOTH matrix instances and asserts:
 *  - the expected status (and error code/message) on each;
 *  - the SAME status and JSON body on both (identical denial).
 * Denied bodies are recorded for the end-of-run leak sweep.
 */
async function expectRestBoth(label, pathname, options, {status, code, error, record = true}) {
  const results = [];
  for (const instance of MATRIX_INSTANCES) {
    const {status: actual, body, bodyText} = await fetchJson(
      `${instance.api}${pathname}`,
      options,
    );
    results.push({instance: instance.name, status: actual, body, bodyText});
    if (actual !== status) {
      fail(`${label}: ${instance.name} returned ${actual} (expected ${status}): ${bodyText}`);
    }
    if (code !== undefined && body?.code !== code) {
      fail(`${label}: ${instance.name} returned code ${JSON.stringify(body?.code)} (expected ${code})`);
    }
    if (error !== undefined && body?.error !== error) {
      fail(`${label}: ${instance.name} returned error ${JSON.stringify(body?.error)} (expected ${JSON.stringify(error)})`);
    }
    if (record) {
      recordDenialBody(`${label} [${instance.name}]`, bodyText);
    }
  }
  const [a, b] = results;
  if (a.status !== b.status || JSON.stringify(a.body) !== JSON.stringify(b.body)) {
    fail(`${label}: denial differs across instances: ${JSON.stringify(a.body)} vs ${JSON.stringify(b.body)}`);
  }
  ok(`${label}: identical on ${MATRIX_INSTANCES.map((i) => i.name).join(' + ')} (${a.status} ${a.body?.code ?? a.body?.error ?? ''})`.trimEnd());
  return results;
}

/**
 * Runs a WS connection attempt against BOTH matrix instances and asserts
 * the same denial (event + reason) on each, with no state served.
 */
async function expectWsDeniedBoth(label, documentId, token) {
  const results = [];
  for (const instance of MATRIX_INSTANCES) {
    const outcome = await attemptConnect(instance, documentId, token);
    results.push(outcome);
    if (outcome.outcome !== 'denied') {
      fail(`${label}: ${instance.name} outcome was "${outcome.outcome}" (expected a denial)`);
    }
    if (outcome.served !== '') {
      fail(`${label}: ${instance.name} served state to a denied connection: ${outcome.served}`);
    }
    for (const marker of leakMarkers) {
      if (outcome.served.includes(marker)) {
        fail(`${label}: ${instance.name} served state containing ${marker} — body leak`);
      }
    }
  }
  const [a, b] = results;
  if (a.reason !== b.reason) {
    fail(`${label}: denial reason differs across instances: ${JSON.stringify(a.reason)} vs ${JSON.stringify(b.reason)}`);
  }
  ok(`${label}: denied identically on ${MATRIX_INSTANCES.map((i) => i.name).join(' + ')} ("${a.reason}")`);
  return results;
}

// ---------------------------------------------------------------------------
// The security matrix
// ---------------------------------------------------------------------------

async function main() {
  await preflightTools();
  tmpDir = realpathSync(mkdtempSync(path.join(realpathSync(os.tmpdir()), 'flowdoc-security-')));
  const serviceToken = await mintToken({
    bucket: 'default', role: 'owner', service: true, admin: true,
    name: 'Security Service',
  });

  await allocateStackPorts();
  await writeOverrideFiles();
  await startStack();

  // -- Setup: buckets, documents, markers --------------------------------
  const alpha = `sec-alpha-${randomUUID().slice(0, 8)}`;
  const beta = `sec-beta-${randomUUID().slice(0, 8)}`;
  for (const bucket of [alpha, beta]) {
    await api(SERVER_1, '/api/buckets', {
      method: 'POST',
      headers: {...auth(serviceToken), 'content-type': 'application/json'},
      body: JSON.stringify({name: bucket}),
    });
  }

  // This matrix proves authentication and ACL semantics, not the tree model.
  // Seed legacy (non-tree) rows directly: API creation is tree-only now, and
  // a tree container has no single collaboration body to edit/cold-load.
  const createDoc = async (bucket, key, title) => {
    const document = {id: randomUUID(), bucket, key, title};
    await compose(
      [
        'exec', '-T', 'db', 'psql', '-U', 'lexical', '-d', 'lexical',
        '-c', `INSERT INTO documents (id, bucket, key, title) VALUES ('${document.id}', '${bucket}', '${key}', '${title}');`,
      ],
      {stdio: 'ignore'},
    );
    return document;
  };

  const docA = await createDoc(alpha, 'security/doc-a', 'Security matrix A');
  const docB = await createDoc(beta, 'security/doc-b', 'Security matrix B');
  const docD = await createDoc(alpha, 'security/doc-d', 'Security matrix D (deleted)');
  // The generic move control uses a legacy (non-tree) document so the
  // service-admin move path is still exercised; tree containers deliberately
  // cannot be relocated by the generic document endpoint.
  const docM = await createDoc(alpha, 'security/doc-m', 'Security matrix M (moved)');

  const markerA = `SEC-A-${randomUUID().slice(0, 8)}`;
  const markerB = `SEC-B-${randomUUID().slice(0, 8)}`;
  const markerD = `SEC-D-${randomUUID().slice(0, 8)}`;
  const viewerMarker = `SEC-VIEWER-${randomUUID().slice(0, 8)}`;
  leakMarkers.push(markerA, markerB, markerD);

  // -- The token set (harness-minted) -------------------------------------
  const ownerDocA = await mintToken({bucket: alpha, documentId: docA.id, role: 'owner', name: 'Owner A'});
  const viewerDocA = await mintToken({bucket: alpha, documentId: docA.id, role: 'viewer', name: 'Viewer A'});
  const editorDocA = await mintToken({bucket: alpha, documentId: docA.id, role: 'editor', name: 'Editor A'});
  const ownerDocB = await mintToken({bucket: beta, documentId: docB.id, role: 'owner', name: 'Owner B'});
  const ownerDocD = await mintToken({bucket: alpha, documentId: docD.id, role: 'owner', name: 'Owner D'});
  const serviceAlphaToken = await mintToken({
    bucket: alpha, role: 'owner', service: true, admin: true, name: 'Security Service Alpha',
  });
  const alphaOwner = await mintToken({bucket: alpha, role: 'owner', name: 'Alpha Owner'});
  const alphaEditor = await mintToken({bucket: alpha, role: 'editor', name: 'Alpha Editor'});
  const alphaPrefix = await mintToken({bucket: alpha, prefix: 'security/', role: 'owner', name: 'Alpha Prefix'});
  const alphaWrongPrefix = await mintToken({bucket: alpha, prefix: 'denied/', role: 'owner', name: 'Alpha Wrong Prefix'});
  const expiredDocA = await mintToken(
    {bucket: alpha, documentId: docA.id, role: 'owner', name: 'Expired'},
    {now: nowSeconds() - 120, expiresIn: 60}, // expired ~60s ago, inside 900s
  );
  const forgedDocA = await mintToken(
    {bucket: alpha, documentId: docA.id, role: 'owner', name: 'Forged'},
    {key: forgedSigningKey},
  );
  const wrongAudienceDocA = await mintToken(
    {bucket: alpha, documentId: docA.id, role: 'owner', name: 'Wrong Audience'},
    {audience: 'some-other-service'},
  );
  const wrongIssuerDocA = await mintToken(
    {bucket: alpha, documentId: docA.id, role: 'owner', name: 'Wrong Issuer'},
    {issuer: 'https://attacker.invalid'},
  );

  // -- Removed dev routes --------------------------------------------------
  await expectRestBoth(
    'dev token minting route is absent',
    '/api/dev/token',
    jsonRequest('POST', null, {documentId: docA.id}),
    {status: 404, record: false},
  );
  ok('the removed dev token route answers 404 on both instances');

  // -- Positive controls (so no denial can pass vacuously) ----------------
  const seederA = connect(SERVER_1, docA.id, ownerDocA);
  const seederB = connect(SERVER_2, docB.id, ownerDocB);
  try {
    await waitForSync(seederA.provider);
    await waitForSync(seederB.provider);
    seederA.doc.getText(SHARED_TEXT).insert(0, markerA);
    seederB.doc.getText(SHARED_TEXT).insert(0, markerB);
  } finally {
    disconnect(seederA);
    disconnect(seederB);
  }
  await sleep(PERSIST_WINDOW_MS);
  const coldControl = await attemptConnect(SERVER_3, docA.id, ownerDocA, SYNC_TIMEOUT_MS);
  if (coldControl.outcome !== 'synced' || !coldControl.served.includes(markerA)) {
    fail(`positive control failed: a cold owner client did not see ${markerA} (outcome ${coldControl.outcome}, served "${coldControl.served}")`);
  }
  ok('positive control: valid tokens sync and the seeded body is served cold from Postgres');
  const alphaPrefixRead = await fetchJson(`${SERVER_1.api}/api/documents/${docA.id}`, {
    headers: auth(alphaPrefix),
  });
  if (alphaPrefixRead.status !== 200) {
    fail(`prefix-scoped owner token could not read its own prefix document (status ${alphaPrefixRead.status})`);
  }
  ok('positive control: prefix-scoped owner token reads documents under its prefix');

  // -- REST authorization matrix (identical on both instances) ------------
  log('# --- REST authorization matrix ---');
  await expectRestBoth(
    'no token -> 401',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', null),
    {status: 401, error: 'Authentication required'},
  );
  await expectRestBoth(
    'expired token -> 401',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', expiredDocA),
    {status: 401, error: 'Invalid or expired access token'},
  );
  await expectRestBoth(
    'forged signature -> 401',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', forgedDocA),
    {status: 401, error: 'Invalid or expired access token'},
  );
  await expectRestBoth(
    'wrong audience -> 401',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', wrongAudienceDocA),
    {status: 401, error: 'Invalid or expired access token'},
  );
  await expectRestBoth(
    'wrong issuer -> 401',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', wrongIssuerDocA),
    {status: 401, error: 'Invalid or expired access token'},
  );
  await expectRestBoth(
    'wrong document (doc token for A on B) -> 404, never 200',
    `/api/documents/${docB.id}`,
    jsonRequest('GET', ownerDocA),
    {status: 404, code: 'NoSuchKey', error: 'Document not found'},
  );
  await expectRestBoth(
    'wrong bucket (alpha scope on a beta document) -> 404',
    `/api/documents/${docB.id}`,
    jsonRequest('GET', alphaOwner),
    {status: 404, code: 'NoSuchKey', error: 'Document not found'},
  );
  await expectRestBoth(
    'wrong prefix (scope does not cover the key) -> 404',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', alphaWrongPrefix),
    {status: 404, code: 'NoSuchKey', error: 'Document not found'},
  );
  await expectRestBoth(
    'bucket widening via path is refused (alpha token on beta bucket) -> 403',
    `/api/buckets/${beta}/documents`,
    jsonRequest('GET', alphaOwner),
    {status: 403, code: 'AccessDenied', error: 'Token is not valid for this bucket'},
  );
  await expectRestBoth(
    'document token cannot list collections -> 403',
    '/api/documents',
    jsonRequest('GET', ownerDocA),
    {status: 403, code: 'AccessDenied', error: 'Document tokens cannot list or create documents'},
  );
  await expectRestBoth(
    'wrong role: viewer cannot import markdown (write capability) -> 403',
    `/api/documents/${docA.id}/markdown`,
    jsonRequest('PUT', viewerDocA, {markdown: '# nope'}),
    {status: 403, error: 'Insufficient permissions'},
  );
  await expectRestBoth(
    'wrong role: viewer cannot delete -> 403',
    `/api/documents/${docA.id}`,
    jsonRequest('DELETE', viewerDocA),
    {status: 403, error: 'Insufficient permissions'},
  );
  await expectRestBoth(
    'wrong role: editor cannot take owner-only actions -> 403',
    `/api/documents/${docA.id}`,
    jsonRequest('PATCH', editorDocA, {title: 'hijacked'}),
    {status: 403, error: 'Insufficient permissions'},
  );
  const survived = await fetchJson(`${SERVER_1.api}/api/documents/${docA.id}`, {
    headers: auth(ownerDocA),
  });
  if (survived.status !== 200 || survived.body?.title !== 'Security matrix A') {
    fail(`denied owner-level writes changed the document: ${JSON.stringify(survived.body)}`);
  }
  ok('denied owner-level writes had no effect (title intact, document present)');

  // Cross-bucket moves.
  await expectRestBoth(
    'cross-bucket move with a scoped owner token -> 403 (destination outside scope)',
    `/api/documents/${docA.id}/move`,
    jsonRequest('POST', alphaOwner, {bucket: beta, key: 'stolen/doc-a'}),
    {status: 403, code: 'AccessDenied', error: 'Destination is outside the token scope'},
  );
  await expectRestBoth(
    'cross-bucket move with an editor token -> 403 (not owner)',
    `/api/documents/${docA.id}/move`,
    jsonRequest('POST', alphaEditor, {bucket: alpha, key: 'security/doc-a-moved'}),
    {status: 403, error: 'Insufficient permissions'},
  );
  const afterMoves = await fetchJson(`${SERVER_1.api}/api/documents/${docA.id}`, {
    headers: auth(ownerDocA),
  });
  if (afterMoves.status !== 200 || afterMoves.body?.bucket !== alpha || afterMoves.body?.key !== 'security/doc-a') {
    fail(`a denied move changed the document location: ${JSON.stringify(afterMoves.body)}`);
  }
  ok(`denied moves left the document in place (${alpha}/security/doc-a)`);

  // Service-token control: moves DO work for the deployment credential, and
  // a real move pulls the document out of the old scope's reach.
  const beforeMove = await fetchJson(`${SERVER_1.api}/api/documents/${docM.id}`, {
    headers: auth(alphaOwner),
  });
  if (beforeMove.status !== 200) {
    fail(`alpha owner could not read docM before the move control (${beforeMove.status})`);
  }
  const moved = await fetchJson(`${SERVER_1.api}/api/documents/${docM.id}/move`, {
    method: 'POST',
    headers: {...auth(serviceAlphaToken), 'content-type': 'application/json'},
    body: JSON.stringify({bucket: beta, key: 'security/doc-m'}),
  });
  if (moved.status !== 200 || moved.body?.bucket !== beta) {
    fail(`service-token move control failed: ${moved.status} ${moved.bodyText}`);
  }
  for (const instance of MATRIX_INSTANCES) {
    const out = await fetchJson(`${instance.api}/api/documents/${docM.id}`, {
      headers: auth(alphaOwner),
    });
    if (out.status !== 404) {
      fail(`after the move control, the alpha-scoped token still reaches docM on ${instance.name}: ${out.status}`);
    }
    recordDenialBody(`post-move scope check [${instance.name}]`, out.bodyText);
  }
  ok(`move control: the service admin JWT moved docM ${alpha} -> ${beta}; the alpha scope now gets 404 on both instances`);

  // -- WebSocket authorization matrix (identical on both instances) -------
  log('# --- WebSocket authorization matrix ---');
  await expectWsDeniedBoth('no token', docA.id, undefined);
  await expectWsDeniedBoth('wrong document (doc token for A on room B)', docB.id, ownerDocA);
  await expectWsDeniedBoth('wrong bucket (alpha scope on a beta room)', docB.id, alphaOwner);
  await expectWsDeniedBoth('wrong prefix (scope does not cover the room)', docA.id, alphaWrongPrefix);
  const expiredWsDenial = await expectWsDeniedBoth('expired token', docA.id, expiredDocA);
  const firstExpiredWsReason = expiredWsDenial[0].reason;
  await expectWsDeniedBoth('forged signature', docA.id, forgedDocA);
  await expectWsDeniedBoth('wrong audience', docA.id, wrongAudienceDocA);

  // -- Replayed credentials ----------------------------------------------
  log('# --- Replayed credentials ---');
  await expectRestBoth(
    'replaying the denied expired token yields the same 401',
    `/api/documents/${docA.id}`,
    jsonRequest('GET', expiredDocA),
    {status: 401, error: 'Invalid or expired access token'},
  );
  // The wire reason Hocuspocus sends for any rejected authentication is the
  // protocol's fixed permission-denied message (the server's exception text
  // never crosses the wire), so the replay property that matters is: the
  // second presentation yields the SAME denial event and reason as the
  // first, on both instances.
  const replayWs = await expectWsDeniedBoth(
    'replaying the denied expired token over WebSocket',
    docA.id,
    expiredDocA,
  );
  if (replayWs[0].reason !== firstExpiredWsReason || replayWs[1].reason !== firstExpiredWsReason) {
    fail(`replayed WS denial differs from the first presentation: ${JSON.stringify(replayWs.map((r) => r.reason))} vs ${JSON.stringify(firstExpiredWsReason)}`);
  }
  ok('replay never weakens a denial (stateless JWT: no jti cache; withdrawn or stale credentials keep failing the same way)');

  // -- Read-only enforcement (viewer connections) -------------------------
  log('# --- Read-only (viewer) enforcement ---');
  for (const instance of MATRIX_INSTANCES) {
    const outcome = await attemptConnect(instance, docA.id, viewerDocA, SYNC_TIMEOUT_MS);
    if (outcome.outcome !== 'synced') {
      fail(`viewer token could not open a read-only room on ${instance.name}: ${outcome.outcome}`);
    }
    if (!outcome.served.includes(markerA)) {
      fail(`viewer on ${instance.name} was not served the document body (read is allowed for viewers)`);
    }
  }
  ok('viewer connections sync read-only on both instances (read is a viewer capability)');
  // A live viewer edits: the server must discard it (read-only connection),
  // and it must never reach a peer or a cold load.
  const viewerLive = connect(SERVER_1, docA.id, viewerDocA);
  const witness = connect(SERVER_2, docA.id, ownerDocA);
  try {
    await waitForSync(viewerLive.provider);
    await waitForSync(witness.provider);
    viewerLive.doc.getText(SHARED_TEXT).insert(0, viewerMarker);
    await sleep(PERSIST_WINDOW_MS);
    if (witness.doc.getText(SHARED_TEXT).toString().includes(viewerMarker)) {
      fail('a read-only (viewer) edit propagated to an owner client — write-capability leak');
    }
  } finally {
    disconnect(viewerLive);
    disconnect(witness);
  }
  await sleep(ROOM_UNLOAD_DELAY_MS);
  const coldAfterViewer = await attemptConnect(SERVER_3, docA.id, ownerDocA, SYNC_TIMEOUT_MS);
  if (coldAfterViewer.outcome !== 'synced' || coldAfterViewer.served.includes(viewerMarker)) {
    fail(
      `a read-only (viewer) edit reached persistence — the server must discard viewer updates ` +
        `(cold served: "${coldAfterViewer.served}")`,
    );
  }
  if (!coldAfterViewer.served.includes(markerA)) {
    fail('cold load lost the legitimate owner content after the viewer edit drill');
  }
  ok("read-only enforcement: the viewer's edit was discarded server-side (never reached the peer or a cold load)");

  // -- Deleted document: eviction + replayed valid-signature token ---------
  log('# --- Deleted document ---');
  const liveD1 = connect(SERVER_1, docD.id, ownerDocD);
  const liveD2 = connect(SERVER_2, docD.id, ownerDocD);
  await waitForSync(liveD1.provider);
  await waitForSync(liveD2.provider);
  liveD1.doc.getText(SHARED_TEXT).insert(0, markerD);
  const closes = Promise.all([
    waitForClose(liveD1.provider, 'docD room on server-1').catch(() => null),
    waitForClose(liveD2.provider, 'docD room on server-2').catch(() => null),
  ]);
  const deleteResult = await fetchJson(`${SERVER_1.api}/api/documents/${docD.id}`, {
    method: 'DELETE',
    headers: auth(ownerDocD),
  });
  if (deleteResult.status !== 204) {
    fail(`owner DELETE of docD returned ${deleteResult.status}: ${deleteResult.bodyText}`);
  }
  const closed = await closes;
  const closeNames = ['server-1', 'server-2'];
  closed.forEach((event, index) => {
    if (event?.reason !== 'Reset Connection') {
      fail(`docD eviction on ${closeNames[index]} closed with ${JSON.stringify(event?.reason)} (expected the eviction close)`);
    }
  });
  try {
    disconnect(liveD1);
    disconnect(liveD2);
  } catch {
    // Already closed by the eviction.
  }
  ok('deleting docD evicted the live rooms on BOTH instances (document_lifecycle notification)');
  await expectWsDeniedBoth('still-validly-signed token replayed on the deleted document', docD.id, ownerDocD);
  await expectRestBoth(
    'reads of the deleted document -> identical 404',
    `/api/documents/${docD.id}`,
    jsonRequest('GET', ownerDocD),
    {status: 404, code: 'NoSuchKey', error: 'Document not found'},
  );

  // -- Rotated document: synthetic key-rotated lifecycle event ------------
  log('# --- Rotated document (synthetic key-rotated lifecycle event) ---');
  const docR = await createDoc(alpha, 'security/doc-r', 'Security matrix R (rotated)');
  const ownerDocR = await mintToken({bucket: alpha, documentId: docR.id, role: 'owner', name: 'Owner R'});
  const liveR1 = connect(SERVER_1, docR.id, ownerDocR);
  const liveR2 = connect(SERVER_2, docR.id, ownerDocR);
  await waitForSync(liveR1.provider);
  await waitForSync(liveR2.provider);
  const rotationCloses = Promise.all([
    waitForClose(liveR1.provider, 'docR room on server-1').catch(() => null),
    waitForClose(liveR2.provider, 'docR room on server-2').catch(() => null),
  ]);
  // The same pg_notify the product's publish helper issues (see
  // document-events.ts) — no shipped endpoint emits `key-rotated` today;
  // this is exactly what a rotation job must publish after commit.
  await pgNotifyLifecycle(`{"documentId":"${docR.id}","kind":"key-rotated"}`);
  const rotatedClosed = await rotationCloses;
  rotatedClosed.forEach((event, index) => {
    if (event?.reason !== 'Reset Connection') {
      fail(`key-rotated eviction on ${closeNames[index]} closed with ${JSON.stringify(event?.reason)} (expected the eviction close)`);
    }
  });
  try {
    disconnect(liveR1);
    disconnect(liveR2);
  } catch {
    // Already closed by the eviction.
  }
  ok('a key-rotated notification evicted the live rooms on BOTH instances (same bridge as delete)');
  // Rotation, unlike deletion, keeps the document: the same still-valid
  // token must open the room again on both instances (fresh room, same
  // key material in this drill).
  for (const instance of MATRIX_INSTANCES) {
    const reopen = await attemptConnect(instance, docR.id, ownerDocR, SYNC_TIMEOUT_MS);
    if (reopen.outcome !== 'synced') {
      fail(`after the key-rotated eviction, the document must remain readable — ${instance.name} gave "${reopen.outcome}"`);
    }
  }
  ok('after the rotation eviction the document is served again on both instances (fresh rooms, valid token)');

  // -- The public ingress: /metrics must not be reachable ------------------
  log('# --- Public ingress (shipped deploy/haproxy/haproxy.cfg) ---');
  async function curlStatus(url, extra = []) {
    const stdout = await runCapture('curl', ['-sk', '-o', '/dev/null', '-w', '%{http_code}', ...extra, url]);
    const status = stdout.trim();
    if (!/^\d{3}$/.test(status)) {
      fail(`curl ${url} returned an unparseable status "${stdout.trim()}"`);
    }
    return Number(status);
  }
  const healthThroughIngress = await curlStatus(`${INGRESS_HTTPS}/api/health`);
  if (healthThroughIngress !== 200) {
    fail(`GET /api/health through the ingress returned ${healthThroughIngress} (expected 200 — the ingress must serve normal traffic)`);
  }
  ok('ingress serves normal API traffic (GET /api/health -> 200)');

  const metricsStatus = await curlStatus(`${INGRESS_HTTPS}/metrics`);
  if (metricsStatus !== 403) {
    fail(`GET /metrics through the public ingress returned ${metricsStatus} (expected 403 — the operational surface must not be public)`);
  }
  ok('/metrics is denied at the public ingress (403)');

  const variants = [
    '/x/../metrics',
    '/./metrics',
    '/a/b/../../metrics',
    '//%2e%2e/metrics',
    '/%2e/metrics',
    '/%6detrics',
  ];
  for (const variant of variants) {
    const status = await curlStatus(`${INGRESS_HTTPS}${variant}`, ['--path-as-is']);
    if (status !== 403) {
      fail(`GET ${variant} (raw path) through the public ingress returned ${status} (expected 403 — the normalizers and the segment deny must hold)`);
    }
  }
  ok('every dot-segment / percent-encoded /metrics variant is denied at the ingress (raw paths, --path-as-is)');

  const redirectStatus = await curlStatus(`${INGRESS_HTTP}/metrics`);
  if (redirectStatus !== 308) {
    fail(`plain-HTTP /metrics returned ${redirectStatus} (expected 308 — the TLS redirect fires before any handler)`);
  }
  ok('plain-HTTP /metrics is redirected to TLS (308), never served');

  // The instance port itself is the monitoring path: reachable, unauthenticated.
  const directMetrics = await fetchJson(`${SERVER_1.api}/metrics`);
  if (directMetrics.status !== 200 || !directMetrics.bodyText.includes('flowdoc_ws_connections')) {
    fail(`direct instance /metrics scrape failed (${directMetrics.status}) — the monitoring path is the private instance port`);
  }
  ok('/metrics stays reachable on the private instance port (monitoring path), denied only at the public edge');

  // An authz denial through the ingress must equal the direct one.
  const throughIngress = await fetchJson(`${INGRESS_HTTPS}/api/documents/${docB.id}`, {
    headers: auth(ownerDocA),
  });
  if (throughIngress.status !== 404 || throughIngress.body?.code !== 'NoSuchKey') {
    fail(`cross-document denial through the ingress returned ${throughIngress.status} ${throughIngress.bodyText} (expected the identical 404)`);
  }
  recordDenialBody('cross-document denial through the ingress', throughIngress.bodyText);
  ok('the authorization matrix holds through the public ingress (same 404 as direct)');

  // A WebSocket upgrades through the shipped WSS listener and syncs.
  const viaIngress = await attemptConnect(
    {name: 'ingress', ws: INGRESS_WSS},
    docA.id,
    ownerDocA,
    SYNC_TIMEOUT_MS,
  );
  if (viaIngress.outcome !== 'synced' || !viaIngress.served.includes(markerA)) {
    fail(`WSS through the ingress did not sync docA (outcome ${viaIngress.outcome}, served "${viaIngress.served}")`);
  }
  ok('collaboration upgrades through the shipped WSS listener (TCP mode, :444) and serves the document');

  // -- Leak sweep ----------------------------------------------------------
  log('# --- Body-leak sweep ---');
  for (const {label, bodyText} of denialBodies) {
    for (const marker of leakMarkers) {
      if (bodyText.includes(marker)) {
        fail(`${label}: response body leaks the document content fragment ${marker}`);
      }
    }
  }
  ok(`no denied response body contains any document's content (${denialBodies.length} responses swept)`);
  ok('no denied WebSocket connection received any document state (asserted per attempt)');

  log(`# security matrix: all ${passed} checks passed`);
}

try {
  await main();
  await teardown();
  process.exit(0);
} catch (error) {
  if (error instanceof SkipError) {
    log(`# security harness: SKIPPED — ${error.message}`);
    log('# a SKIP is never a pass: fix the environment and re-run for a green result');
    await teardown();
    process.exit(2);
  }
  log('# security harness: FAILED');
  log(String(error?.stack ?? error));
  await dumpLogs().catch(() => undefined);
  await teardown();
  process.exit(1);
}
