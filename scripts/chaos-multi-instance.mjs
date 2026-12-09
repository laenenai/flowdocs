#!/usr/bin/env node
/**
 * Failure-injection harness for the multi-instance deployment (Task 16).
 *
 * Modes (one per invocation, or several in order):
 *
 *   kill-instance     docker kill server-2 mid-edit; clients reconnect to
 *                     another instance; observed content and presence
 *                     recover; the room is not split.
 *   drain             SIGTERM server-2; /api/ready flips to not-ready BEFORE
 *                     the collaboration socket closes with 1012; every edit
 *                     the draining instance accepted is flushed and served
 *                     by the surviving instances afterwards.
 *   redis-blackhole   a delivery blackhole in front of Redis: PING, AUTH
 *                     and SUBSCRIBE still flow (the connections look
 *                     healthy) while PUBLISH is swallowed and pub/sub
 *                     pushes are dropped; /ws/ready fails within 8s on
 *                     every instance and the live sockets close with
 *                     1013 while /api/ready stays true and PING through
 *                     the proxy keeps answering PONG; after the restore
 *                     readiness re-admits and cross-instance fan-out
 *                     resumes.
 *   redis-failover    [HA stack] stop the Redis primary; Sentinel promotes
 *                     the replica; readiness recovers, clients resync, and
 *                     history is not duplicated.
 *   postgres-failover [HA stack] enable synchronous Patroni replication
 *                     and assert it (pg_stat_replication.sync_state), then
 *                     hard-stop (SIGKILL) the primary — the realistic
 *                     primary-host death with no graceful lock release,
 *                     so the standby promotes only after the DCS lock
 *                     TTL; API/DB writes fail closed, readiness fails,
 *                     the Postgres health monitor FENCES collaboration
 *                     (1013 closes, new connections refused), then
 *                     everything recovers through pg-lb; the
 *                     pre-failover committed version survives the
 *                     promotion (metadata RPO 0 under synchronous
 *                     commit) and history is not duplicated. (A
 *                     graceful `docker stop` demotes and hands over
 *                     nearly seamlessly — recorded in the proof
 *                     document.)
 *   partition         a TWO-SIDED split: server-2 and server-3 move to
 *                     their own network (internally connected, cut from
 *                     the quorum services Postgres/Redis); the minority
 *                     side fences itself (readiness false, 1013 closes,
 *                     new connections refused by the admission gate)
 *                     while the majority keeps serving and storing; after
 *                     the heal both sides agree on the complete state —
 *                     no dual primary.
 *   openbao-down      cut OpenBao off the network (dev-mode OpenBao is
 *                     memory-only, so a container stop destroys the key
 *                     material — permanent key loss, not an outage; the
 *                     network cut produces the identical app-side
 *                     unreachability while the key survives); live rooms
 *                     keep serving on the cached DEKs, then stores fail
 *                     closed at TTL expiry; document/asset operations
 *                     fail closed with no plaintext fallback; after the
 *                     cut heals everything flushes and a cold instance
 *                     serves the full state.
 *   s3-down           stop object storage; document text editing continues
 *                     while asset reads/writes fail with clear errors;
 *                     after restart asset operations recover.
 *
 * Stack selection:
 *   - kill-instance, drain, redis-blackhole, partition use
 *     docker-compose.multi.yml (project flowdoc-chaos).
 *   - openbao-down and s3-down use docker-compose.multi.yml plus a
 *     runtime-generated override that adds OpenBao / SeaweedFS and points
 *     the instances at them (ENCRYPTION_PROVIDER=openbao, STORAGE_PROVIDER=s3).
 *   - redis-failover and postgres-failover use docker-compose.ha.yml
 *     (Patroni/etcd + Sentinel) by default. When the local HA profile
 *     cannot run, they fall back to a staging cluster described by:
 *
 *       BASE_URLS          instance endpoints; items separated by ";" and
 *                          each item "api=<url>,ws=<url>,health=<url>",
 *                          e.g.
 *                          "api=http://10.0.0.1:3000,ws=ws://10.0.0.1:1234,health=http://10.0.0.1:1235;api=http://10.0.0.2:3000,..."
 *       DATABASE_URL       staging Postgres DSN. Accepted and recorded
 *                          for the proof document; the harness opens no
 *                          database connection — every assertion runs
 *                          through the instance HTTP APIs.
 *       REDIS_SENTINELS    comma-separated sentinel host[:port] list
 *                          (required with BASE_URLS for redis-failover,
 *                          else the mode SKIPs). REDIS_SENTINEL_PASSWORD
 *                          authenticates to the Sentinels; REDIS_PASSWORD
 *                          authenticates the harness's PING probe of the
 *                          promoted master (the data-node path). The
 *                          harness queries the Sentinels to observe the
 *                          promotion and triggers it via SENTINEL FAILOVER.
 *       PATRONI_API_URLS   (postgres-failover only) comma-separated Patroni
 *                          REST endpoints; the switchover is triggered via
 *                          POST /switchover with the REAL member names
 *                          discovered from GET /cluster. Without them the staging
 *                          postgres-failover mode is SKIPped, not faked.
 *
 * Exit codes:
 *   0  every requested mode passed
 *   1  an assertion failed (compose logs are dumped)
 *   2  a mode was SKIPped/BLOCKed by the environment (cannot run locally
 *      and no staging endpoints were provided) — never a silent pass
 *   3  usage error
 *
 * The blackhole mode fronts Redis with scripts/redis-blackhole-proxy.mjs
 * (bind-mounted into a node:22-alpine container): in forward mode it is a
 * transparent RESP proxy; triggered via its HTTP control port it swallows
 * PUBLISH (answering :0) and drops message/pmessage pushes while PING and
 * every other command still flow — the designed "PING succeeds, delivery
 * dead" failure, which `docker pause` could not produce (a paused process
 * fails PING too).
 *
 * Assertions are real: every mode drives Hocuspocus clients against the
 * instances, observes close codes (1012/1013) and readiness transitions
 * first-hand, and always restores the stack in `finally`.
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, writeFileSync, rmSync} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {HocuspocusProvider} from '@hocuspocus/provider';
import * as Y from 'yjs';

import {createTokenIssuer} from './lib/token-issuer.mjs';
import {ownerToken, writeAuthOverride} from './lib/harness-auth.mjs';
import {remoteAuthToken} from './lib/remote-auth.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// Fixed project name: isolated from the dev stacks and from the Task 15
// harness (flowdoc-multi-e2e), and deterministic for `down -v` in finally.
const COMPOSE_PROJECT = 'flowdoc-chaos';
const MULTI_FILE = 'docker-compose.multi.yml';
const HA_FILE = 'docker-compose.ha.yml';
const AUTH_OVERRIDE = path.join(ROOT, '.superpowers', `chaos-auth-${process.pid}.yml`);

// Staging modes point BASE_URLS at a remote cluster that never saw our
// generated public key, so they must supply an externally minted token.
const REMOTE_BASE_URLS = (process.env.BASE_URLS ?? '').trim() !== '';
let issuer;
let setupToken;
if (REMOTE_BASE_URLS) {
  setupToken = remoteAuthToken(process.env, 'CHAOS');
} else {
  issuer = await createTokenIssuer({audience: 'flowdoc-chaos'});
  setupToken = await ownerToken(issuer);
  writeAuthOverride(AUTH_OVERRIDE, issuer);
}
process.once('exit', () => issuer?.cleanup());
// The multi stack fixes its network name in the compose file.
const MULTI_NETWORK = 'flowdoc-multi';

const MODES = [
  'kill-instance',
  'drain',
  'redis-blackhole',
  'redis-failover',
  'postgres-failover',
  'partition',
  'openbao-down',
  's3-down',
];

// The published host-port triples (identical for docker-compose.multi.yml
// and docker-compose.ha.yml), addressed directly — no ingress sits in
// front, so readiness/close-code claims are made against named instances.
const LOCAL_INSTANCES = [
  {
    name: 'server-1',
    api: 'http://127.0.0.1:3001',
    ws: 'ws://127.0.0.1:1234',
    wsHealth: 'http://127.0.0.1:1235',
  },
  {
    name: 'server-2',
    api: 'http://127.0.0.1:3002',
    ws: 'ws://127.0.0.1:1236',
    wsHealth: 'http://127.0.0.1:1237',
  },
  {
    name: 'server-3',
    api: 'http://127.0.0.1:3003',
    ws: 'ws://127.0.0.1:1238',
    wsHealth: 'http://127.0.0.1:1239',
  },
];

// HA stack extras published by docker-compose.ha.yml: the Patroni REST APIs
// (pg-1 :8008, pg-2 :8009) and the Sentinel trio (:26379..26381).
const PATRONI = [
  {name: 'pg-1', rest: 'http://127.0.0.1:8008'},
  {name: 'pg-2', rest: 'http://127.0.0.1:8009'},
];
const SENTINELS = ['127.0.0.1:26379', '127.0.0.1:26380', '127.0.0.1:26381'];
const REDIS_MASTER_NAME = 'mymaster';

// Shared Y.Text name, exactly like the Task 15 harness.
const SHARED_TEXT = 'chaos';

// The heartbeat fence trips after 3 missed 2s intervals (~6s); the HA
// window the brief allows for /ws/ready to fail is 8s.
const FENCE_WINDOW_MS = 8_000;
const READY_TIMEOUT_MS = 300_000;
const SYNC_TIMEOUT_MS = 15_000;
const CLOSE_TIMEOUT_MS = 20_000;
const PROPAGATION_TIMEOUT_MS = 10_000;
// The collaboration server stores with a 1s debounce (5s max); waiting past
// the max debounce guarantees an accepted edit is durable in Postgres.
const STORE_MAX_DEBOUNCE_MS = 5_000;
const DRAIN_DELAY_MS = 30_000; // docker-compose stacks use the default
const HTTP_TIMEOUT_MS = 30_000;

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
const providers = new Set();
const tempFiles = [];
let stackFiles = [];
let stackLabel = '';
let shuttingDown = false;

function log(line) {
  console.log(line);
}

function ok(message) {
  console.log(`ok - ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class ChaosError extends Error {}

function fail(message) {
  throw new ChaosError(message);
}

function assert(condition, message) {
  if (!condition) {
    fail(message);
  }
}

/**
 * Spawns and captures stdout/stderr (used for docker inspect/exec/logs and
 * compose ps, where the harness parses the output). stdio:'inherit' is
 * used for compose up/down where a human should see the progress.
 */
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

function runInherit(command, args, options = {}) {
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
          `${command} ${args.join(' ')} exited with ${signal ? `signal ${signal}` : `code ${code}`}`,
        ),
      );
    });
  });
}

function composeArgs(files, args) {
  const withAuth = issuer === undefined || files.includes(AUTH_OVERRIDE)
    ? files
    : [...files, AUTH_OVERRIDE];
  return ['compose', '-p', COMPOSE_PROJECT, ...withAuth.flatMap((f) => ['-f', f]), ...args];
}

function composeCapture(files, args, options = {}) {
  return runCapture('docker', composeArgs(files, args), options);
}

async function composeCaptureOk(files, args, options = {}) {
  const stdout = await runCaptureOk('docker', composeArgs(files, args), options);
  return stdout;
}

function composeInherit(files, args, options = {}) {
  return runInherit('docker', composeArgs(files, args), options);
}

function dockerCapture(args, options = {}) {
  return runCapture('docker', args, options);
}

async function dockerCaptureOk(args, options = {}) {
  return runCaptureOk('docker', args, options);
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
  const observed = lastError
    ? String(lastError)
    : JSON.stringify(last, null, 2);
  throw new Error(`${label} timed out after ${timeoutMs}ms; last: ${observed}`);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? HTTP_TIMEOUT_MS);
  try {
    const response = await fetch(url, {...options, signal: controller.signal});
    const body = await response.text();
    let parsed = null;
    if (body !== '') {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = body;
      }
    }
    return {status: response.status, ok: response.ok, body: parsed};
  } finally {
    clearTimeout(timer);
  }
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

function auth(token) {
  return {authorization: `Bearer ${token}`};
}

// Tokens are minted by the harness's per-run issuer; the generated Compose
// override mounts its public key into every instance. The instance argument is
// kept so reconnects stay explicit about where the client will dial.
async function documentToken(instance, documentId, role = 'owner', name = 'Chaos') {
  if (REMOTE_BASE_URLS) {
    return setupToken;
  }
  return issuer.mint({
    actor: {id: name, name},
    bucket: 'default',
    documentId,
    role,
  });
}

async function createDocument(instance, title) {
  const created = await api(instance, '/api/documents', {
    method: 'POST',
    headers: {authorization: `Bearer ${setupToken}`, 'content-type': 'application/json'},
    body: JSON.stringify({title}),
  });
  const document = created?.document;
  if (typeof document?.id !== 'string') {
    fail(`Create on ${instance.name} returned no id: ${JSON.stringify(document)}`);
  }
  return document;
}

async function history(instance, documentId, token) {
  const body = await api(instance, `/api/documents/${documentId}/history`, {
    headers: auth(token),
  });
  return body.versions;
}

// ---------------------------------------------------------------------------
// Collaboration client helpers
// ---------------------------------------------------------------------------

function connect(instance, documentId, token, name = 'chaos') {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: instance.ws,
    name: documentId,
    document: doc,
    token,
  });
  provider.setAwarenessField('user', {name, color: '#0f766e'});
  providers.add(provider);
  return {doc, provider, instance};
}

function disconnect(client) {
  if (!client) {
    return;
  }
  providers.delete(client.provider);
  try {
    client.provider.destroy();
  } catch {
    // A provider already torn down by its own reconnect flow is fine.
  }
}

async function destroyAll() {
  for (const provider of [...providers]) {
    providers.delete(provider);
    try {
      provider.destroy();
    } catch {
      // Ignore: teardown must never mask the test result.
    }
  }
}

function sharedText(doc) {
  return doc.getText(SHARED_TEXT).toString();
}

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
 * Collects every close event (code + reason + timestamp). The fence and the
 * drain both send a protocol-level close (surfaced as code 1000 with the
 * reason string) AND the real raw close frame (1013 / 1012), so assertions
 * must look for the raw code in the collected set.
 */
function collectCloses(client, sink) {
  client.provider.on('close', ({event}) => {
    sink.push({
      code: event?.code ?? null,
      reason: event?.reason ?? null,
      at: Date.now(),
    });
  });
}

function waitForClose(client, label, timeoutMs = CLOSE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.provider.off('close', onClose);
      reject(new Error(`${label}: timed out waiting for the socket to close`));
    }, timeoutMs);
    const onClose = (event) => {
      clearTimeout(timer);
      client.provider.off('close', onClose);
      resolve(event?.event ?? event ?? null);
    };
    client.provider.on('close', onClose);
  });
}

/**
 * The fence and the drain both send a protocol-level close first (which
 * surfaces as a synthetic code-1000 event carrying the reason) and the RAW
 * close frame (1013 / 1012) immediately after — so the raw code must be
 * awaited, not assumed to be the first event.
 */
function waitForCloseCode(closes, code, label, timeoutMs = 5_000) {
  return waitFor(
    `${label}: close frame with code ${code}`,
    () => closes.find((close) => close.code === code) ?? null,
    (close) => close !== null,
    timeoutMs,
  );
}

function awarenessNames(provider) {
  const names = new Set();
  for (const state of provider.awareness.getStates().values()) {
    const user = state?.user;
    if (user && typeof user.name === 'string') {
      names.add(user.name);
    }
  }
  return names;
}

/**
 * Polls a client's document text for markers `PREFIX<digits>` and unions
 * everything seen into `seen`. Returns the current full set.
 */
function scanMarkers(doc, prefix) {
  const text = sharedText(doc);
  const found = new Set();
  const pattern = new RegExp(`${prefix}(\\d+)`, 'g');
  let match;
  while ((match = pattern.exec(text)) !== null) {
    found.add(Number(match[1]));
  }
  return found;
}

function waitForMarkers(doc, prefix, expected, label, timeoutMs = PROPAGATION_TIMEOUT_MS) {
  return waitFor(
    label,
    () => scanMarkers(doc, prefix),
    (seen) => expected.every((seq) => seen.has(seq)),
    timeoutMs,
  );
}

function insertMarker(doc, prefix, seq) {
  doc.getText(SHARED_TEXT).insert(0, `${prefix}${seq};`);
}

/**
 * A client that fails over to another instance when its socket dies — the
 * client-visible behavior the production ingress (no affinity) provides.
 * The local proof stacks have no ingress, so the harness dials the next
 * instance itself and mints a fresh issuer token. Reconnects land on a FRESH
 * Y.Doc so the served state
 * comes from the fleet, never from this client's own memory.
 */
class ResilientClient {
  constructor({instances, documentId, name, startIndex = 0}) {
    this.instances = instances;
    this.documentId = documentId;
    this.name = name;
    this.index = startIndex;
    this.client = null;
    this.closes = [];
    this.reconnects = [];
    this.errors = [];
    this._swapping = null;
  }

  get instance() {
    return this.instances[this.index];
  }

  get doc() {
    return this.client?.doc;
  }

  get provider() {
    return this.client?.provider;
  }

  async connect() {
    const instance = this.instance;
    const token = await documentToken(instance, this.documentId, 'owner', this.name);
    const client = connect(instance, this.documentId, token, this.name);
    collectCloses(client, this.closes);
    client.provider.on('close', () => {
      this._swapping ??= this._failOver().catch(() => {});
    });
    this.client = client;
    return client;
  }

  async _failOver() {
    const downAt = Date.now();
    const previous = this.instance;
    try {
      this.provider?.disconnect();
    } catch {
      // Already gone.
    }
    disconnect(this.client);
    try {
      this.index = (this.index + 1) % this.instances.length;
      const client = await this.connect();
      await waitForSync(client.provider, 15_000);
      this.reconnects.push({
        from: previous.name,
        to: this.instance.name,
        ms: Date.now() - downAt,
      });
    } catch (error) {
      this.errors.push(String(error instanceof Error ? error.message : error));
      throw error;
    } finally {
      this._swapping = null;
    }
  }

  async waitForReconnects(count, timeoutMs = 20_000) {
    await waitFor(
      `reconnect(s) of ${this.name}`,
      () => this.reconnects.length,
      (n) => n >= count,
      timeoutMs,
    );
    return this.reconnects;
  }

  destroy() {
    disconnect(this.client);
    this.client = null;
  }
}

// ---------------------------------------------------------------------------
// Redis Sentinel + Patroni probes
// ---------------------------------------------------------------------------

function encodeResp(args) {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const value = String(arg);
    out += `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  }
  return out;
}

/** Minimal RESP reply reader for one command response. */
export function readResp(buffer, offset) {
  if (offset >= buffer.length) {
    throw new Error('incomplete reply');
  }
  const type = buffer.toString('latin1', offset, offset + 1);
  const lineEnd = buffer.indexOf('\r\n', offset);
  if (lineEnd === -1) {
    throw new Error('incomplete reply');
  }
  const line = buffer.toString('latin1', offset + 1, lineEnd);
  if (type === '+') {
    return {value: line, next: lineEnd + 2};
  }
  if (type === '-') {
    return {value: new Error(line), next: lineEnd + 2};
  }
  if (type === ':') {
    return {value: Number(line), next: lineEnd + 2};
  }
  if (type === '$') {
    const length = Number(line);
    if (length === -1) {
      return {value: null, next: lineEnd + 2};
    }
    const start = lineEnd + 2;
    // A bulk payload can arrive split across TCP chunks: only parse it
    // once every byte (plus the trailing CRLF) is buffered.
    if (buffer.length < start + length + 2) {
      throw new Error('incomplete reply');
    }
    const value = buffer.toString('utf8', start, start + length);
    return {value, next: start + length + 2};
  }
  if (type === '*') {
    const count = Number(line);
    if (count === -1) {
      return {value: null, next: lineEnd + 2};
    }
    const items = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i += 1) {
      const parsed = readResp(buffer, cursor);
      items.push(parsed.value);
      cursor = parsed.next;
    }
    return {value: items, next: cursor};
  }
  throw new Error(`Unsupported RESP type ${JSON.stringify(type)}`);
}

/**
 * Runs one command against a Redis-compatible endpoint. When a password
 * is set, AUTH is pipelined ahead of the command and BOTH replies are
 * consumed in order — resolving on the first reply returned AUTH's
 * `+OK` for every authed command, so a Sentinel query with
 * REDIS_SENTINEL_PASSWORD set could never see the address array.
 */
export async function redisCommand({host, port, password}, args, timeoutMs = 5_000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({host, port});
    let buffer = Buffer.alloc(0);
    // Replies still owed, ACROSS data events: AUTH's +OK and the
    // command's reply can arrive in separate TCP chunks, so this must
    // live beside `buffer` — re-initializing it per data event consumed
    // the command reply as AUTH's and the query died on the socket
    // timeout.
    let pending = password ? 2 : 1;
    let settled = false;
    const finish = (fn) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        fn();
      }
    };
    socket.on('error', (error) => finish(() => reject(error)));
    socket.setTimeout(timeoutMs, () =>
      finish(() => reject(new Error(`redis command timed out after ${timeoutMs}ms`))),
    );
    socket.on('connect', () => {
      if (password) {
        socket.write(encodeResp(['AUTH', password]));
      }
      socket.write(encodeResp(args));
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (pending > 0) {
        let parsed;
        try {
          parsed = readResp(buffer, 0);
        } catch {
          return; // incomplete reply: wait for more data
        }
        buffer = buffer.subarray(parsed.next);
        if (parsed.value instanceof Error) {
          finish(() => reject(parsed.value));
          return;
        }
        pending -= 1;
        if (pending === 0) {
          const value = parsed.value;
          finish(() => resolve(value));
        }
      }
    });
  });
}

function parseSentinels(raw) {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [host, port] = entry.split(':');
      return {host, port: port ? Number(port) : 26379};
    });
}

async function sentinelMaster(sentinels, name, password) {
  for (const sentinel of sentinels) {
    try {
      const reply = await redisCommand(
        {...sentinel, password},
        ['SENTINEL', 'get-master-addr-by-name', name],
      );
      if (Array.isArray(reply) && reply.length === 2) {
        return {host: reply[0], port: Number(reply[1]), via: sentinel};
      }
    } catch {
      // Try the next Sentinel.
    }
  }
  throw new Error(`No Sentinel answered get-master-addr-by-name for ${name}`);
}

async function patroniPrimary(nodes) {
  for (const node of nodes) {
    const response = await fetchJson(`${node.rest}/primary`, {timeoutMs: 5_000}).catch(
      () => ({status: 0, ok: false, body: null}),
    );
    if (response.ok) {
      return node;
    }
  }
  return null;
}

/**
 * Picks the healthy leader from a `GET /cluster` member list. A healthy
 * Patroni leader reports role "leader" and state "running" (the
 * documented Patroni API states are running, streaming, stopped,
 * creating, starting, restart, crash, wait).
 */
export function selectPatroniLeader(members) {
  if (!Array.isArray(members)) {
    return null;
  }
  return (
    members.find(
      (member) =>
        member?.role === 'leader' && member?.state === 'running',
    ) ?? null
  );
}

/**
 * Picks a switchover candidate from a `GET /cluster` member list: a
 * replica (or synchronous standby) that is streaming — the state a
 * HEALTHY replica reports; "running" is accepted too for the moment
 * right after a restart — and is not the leader itself. Requiring
 * state "running" here rejected every healthy streaming replica and
 * failed the staging mode deterministically before the switchover.
 */
export function selectPatroniCandidate(members, leaderName) {
  if (!Array.isArray(members)) {
    return null;
  }
  return (
    members.find(
      (member) =>
        (member?.role === 'replica' || member?.role === 'sync_standby') &&
        (member?.state === 'streaming' || member?.state === 'running') &&
        member?.name !== leaderName,
    ) ?? null
  );
}

// ---------------------------------------------------------------------------
// Stack lifecycle
// ---------------------------------------------------------------------------

/** Fails fast when something else already holds the published host ports. */
async function preflightPorts(needed) {
  const busy = [];
  await Promise.all(
    needed.map(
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
        `(a dev server or a previous run) is holding them; stop it before running chaos modes`,
    );
  }
}

const INSTANCE_PORTS = [3001, 3002, 3003, 1234, 1235, 1236, 1237, 1238, 1239];

async function startStack(files, label, extras = []) {
  stackFiles = files;
  stackLabel = label;
  log(`# stack: docker compose project "${COMPOSE_PROJECT}" (${label})`);

  await preflightPorts([...INSTANCE_PORTS, ...extras]);

  // Best-effort cleanup of a previous crashed run of THIS project.
  try {
    await composeInherit(files, ['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Nothing was running.
  }

  await composeInherit(files, [
    'up',
    '-d',
    '--build',
    '--wait',
    '--wait-timeout',
    '600',
  ]);

  const instances = LOCAL_INSTANCES;
  for (const instance of instances) {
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
    log(`# ${instance.name}: ready (api + ws)`);
  }
  return instances;
}

async function containerId(service) {
  const stdout = await composeCaptureOk(stackFiles, ['ps', '-q', service]);
  const id = stdout.trim();
  if (id === '') {
    fail(`no container found for service ${service} in project ${COMPOSE_PROJECT}`);
  }
  return id;
}

async function containerName(service) {
  return (await dockerCaptureOk(['inspect', await containerId(service), '--format', '{{.Name}}'])).trim();
}

async function containerState(service) {
  const stdout = await dockerCaptureOk([
    'inspect',
    await containerId(service),
    '--format',
    '{{.State.Status}} {{.State.ExitCode}}',
  ]);
  return stdout.trim();
}

async function containerLogs(service, sinceIso) {
  // compose logs merges the container's stdout AND stderr into one stream.
  // That matters: the heartbeat fence line and the fail-closed store errors
  // are console.error output, which plain `docker logs` routes to its own
  // stderr — invisible to a stdout-only capture.
  const args = ['logs', '--no-color', '--timestamps', '--tail', '800', service];
  if (sinceIso) {
    args.push('--since', sinceIso);
  }
  return composeCaptureOk(stackFiles, args);
}

async function dumpLogs() {
  for (const service of ['server-1', 'server-2', 'server-3']) {
    try {
      const logs = await containerLogs(service);
      log(`\n# ----- ${service} logs (tail) -----`);
      log(logs.split('\n').slice(-60).join('\n'));
    } catch {
      // Best effort: the log dump must never mask the actual failure.
    }
  }
}

/**
 * Runs `fetch` inside a service's container and returns the HTTP status
 * (or 'ERR ...'). Used to prove a dependency is reachable from the docker
 * network itself (e.g. OpenBao after a network cut, where the host has no
 * published port to probe).
 */
async function execFetchStatus(service, url, timeoutMs = 9_000) {
  const script =
    `fetch('${url}',{signal:AbortSignal.timeout(${timeoutMs})})` +
    `.then(r=>console.log(r.status)).catch(e=>console.log('ERR '+String(e)))`;
  const stdout = await dockerCaptureOk(['exec', await containerId(service), 'node', '-e', script]);
  return Number.parseInt(stdout.trim(), 10); // NaN on 'ERR ...'
}

/**
 * Readiness probe from INSIDE the container, over loopback. Used while a
 * container is partitioned from every docker network: the docker exec
 * channel rides the daemon socket, not the container network. The inner
 * fetch timeout is generous on purpose: under a partition the first probe
 * can HANG on the dead-but-not-closed Postgres pool connections — that
 * unresponsiveness is itself the ingress-removal signal (deploy probe
 * timeout is 3s) and is recorded by the caller, not treated as an error.
 */
async function selfProbe(service, pathname, inContainerPort, timeoutMs = 9_000) {
  const script =
    `fetch('http://127.0.0.1:${inContainerPort}${pathname}',{signal:AbortSignal.timeout(${timeoutMs})})` +
    `.then(r=>r.text()).then(t=>console.log(t)).catch(e=>console.log(JSON.stringify({probeError:String(e)})))`;
  const stdout = await dockerCaptureOk(['exec', await containerId(service), 'node', '-e', script]);
  const raw = stdout.trim();
  try {
    return JSON.parse(raw);
  } catch {
    return {unparsed: raw};
  }
}

/**
 * Raw WebSocket upgrade probe across the minority network: exec a tiny
 * node client inside `fromService` that dials `targetService`'s
 * collaboration listener with a well-formed upgrade request. Returns
 * {status} for an HTTP answer (the admission gate's 503), {upgraded:
 * true} for a completed 101 handshake (a room WAS served — a
 * second-primary violation), or {error}/{timeout} when the dial itself
 * failed. Used by the partition mode to prove the GATE (not the severed
 * ingress path) is what refuses new rooms on the split side.
 */
async function minorityUpgradeProbe(fromService, targetService) {
  const script = [
    "const http = require('http');",
    "const done = (out) => process.stdout.write(JSON.stringify(out), () => process.exit(0));",
    "const req = http.request({",
    `  host: '${targetService}', port: 1234, path: '/',`,
    "  headers: {",
    "    Connection: 'Upgrade', Upgrade: 'websocket',",
    "    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13',",
    "  },",
    "}, (res) => done({status: res.statusCode}));",
    "req.on('upgrade', () => done({upgraded: true}));",
    "req.on('error', (e) => done({error: String(e)}));",
    "req.setTimeout(8000, () => { req.destroy(); done({timeout: true}); });",
    "req.end();",
  ].join('\n');
  const stdout = await dockerCaptureOk(['exec', await containerId(fromService), 'node', '-e', script]);
  const raw = stdout.trim();
  try {
    return JSON.parse(raw);
  } catch {
    return {unparsed: raw};
  }
}

/**
 * Waits until the partitioned instance's own readiness endpoint reports
 * ready:false. Probes that time out (the endpoint hung on a dead pooled
 * connection) are recorded as unresponsive windows — an ingress with a
 * bounded probe timeout removes the instance during exactly those windows
 * — and the loop continues until the definitive not-ready state is
 * observed.
 */
async function waitForSelfProbeFalse(service, pathname, port, timeoutMs) {
  const startedAt = Date.now();
  const unresponsive = [];
  const body = await waitFor(
    `${service} ${pathname} to report not-ready (self-probe)`,
    async () => {
      const probe = await selfProbe(service, pathname, port);
      if (probe?.probeError !== undefined) {
        unresponsive.push(Date.now() - startedAt);
        return {ready: true, probeError: probe.probeError};
      }
      return probe;
    },
    (probe) => probe?.ready === false,
    timeoutMs,
  );
  return {body, unresponsiveWindows: unresponsive};
}

async function teardown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await destroyAll();
  try {
    await composeInherit(stackFiles, ['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Best effort: teardown must not mask the test result.
  }
  for (const file of tempFiles.splice(0)) {
    try {
      rmSync(file);
    } catch {
      // Best effort.
    }
  }
}

process.once('SIGINT', () => {
  void teardown().finally(() => process.exit(130));
});
process.once('SIGTERM', () => {
  void teardown().finally(() => process.exit(143));
});

// ---------------------------------------------------------------------------
// Runtime compose overrides (openbao-down / s3-down)
// ---------------------------------------------------------------------------

function writeOverride(name, content) {
  const dir = path.join(os.tmpdir(), 'opencode');
  const file = path.join(dir, `flowdoc-chaos-${name}-${randomUUID().slice(0, 8)}.yml`);
  writeFileSync(file, content);
  tempFiles.push(file);
  return file;
}

// Adds a delivery-blackhole proxy in front of Redis and points every
// instance at it (REDIS_URL override). The real blackhole injection for
// review I8: PING/AUTH/SUBSCRIBE keep flowing (the connections look
// perfectly healthy) while PUBLISH is swallowed and pub/sub pushes are
// dropped — unlike `docker pause`, which freezes the process and fails
// PING too.
function redisBlackholeOverride() {
  const server = (name) => `
  ${name}:
    environment:
      REDIS_URL: redis://redis-proxy:6380
    depends_on:
      redis-proxy:
        condition: service_healthy
`;
  return writeOverride(
    'blackhole',
    `# Generated by scripts/chaos-multi-instance.mjs (redis-blackhole mode).
services:
  redis-proxy:
    image: node:22-alpine
    volumes:
      - ${path.join(ROOT, 'scripts', 'redis-blackhole-proxy.mjs')}:/proxy.mjs:ro
    command: ["node", "/proxy.mjs"]
    environment:
      UPSTREAM_HOST: redis
      UPSTREAM_PORT: "6379"
      LISTEN_PORT: "6380"
      CONTROL_PORT: "6381"
    ports:
      # The harness PINGs through the proxy from the host to prove the
      # transport answers while delivery is blackholed.
      - "6390:6380"
    depends_on:
      redis:
        condition: service_healthy
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1:6381/status || exit 1"]
      interval: 2s
      timeout: 3s
      retries: 30
${server('server-1')}${server('server-2')}${server('server-3')}`,
  );
}

// Adds OpenBao to the multi stack and switches the instances to
// ENCRYPTION_PROVIDER=openbao (the e2e profile's dev OpenBao).
function openBaoOverride() {
  const server = (name) => `
  ${name}:
    environment:
      ENCRYPTION_PROVIDER: openbao
      OPENBAO_ADDR: http://openbao:8200
      OPENBAO_TOKEN: lexical-e2e-root
      OPENBAO_ALLOW_HTTP: "true"
    depends_on:
      openbao:
        condition: service_healthy
`;
  return writeOverride(
    'openbao',
    `# Generated by scripts/chaos-multi-instance.mjs (openbao-down mode).
services:
  openbao:
    image: quay.io/openbao/openbao:2.2.1
    cap_add:
      - IPC_LOCK
    environment:
      BAO_ADDR: http://127.0.0.1:8200
      BAO_DEV_ROOT_TOKEN_ID: lexical-e2e-root
    command:
      - server
      - -dev
      - -dev-root-token-id=lexical-e2e-root
      - -dev-listen-address=0.0.0.0:8200
    healthcheck:
      test: ["CMD-SHELL", "bao status >/dev/null 2>&1"]
      interval: 2s
      timeout: 3s
      retries: 30
${server('server-1')}${server('server-2')}${server('server-3')}`,
  );
}

// Adds SeaweedFS (S3 gateway) and switches the instances to STORAGE_PROVIDER=s3.
function s3Override() {
  const server = (name) => `
  ${name}:
    environment:
      STORAGE_PROVIDER: s3
      S3_ENDPOINT: http://seaweedfs:8333
      S3_BUCKET: lexical-assets
      S3_REGION: us-east-1
      S3_ACCESS_KEY_ID: lexical
      S3_SECRET_ACCESS_KEY: lexical-e2e-secret
      S3_FORCE_PATH_STYLE: "true"
      S3_AUTO_CREATE_BUCKET: "true"
    depends_on:
      seaweedfs:
        condition: service_healthy
`;
  return writeOverride(
    's3',
    `# Generated by scripts/chaos-multi-instance.mjs (s3-down mode).
services:
  seaweedfs:
    image: chrislusf/seaweedfs:latest
    command:
      - server
      - -dir=/data
      - -s3
      - -s3.port=8333
      - -s3.config=/etc/seaweedfs/s3.json
      - -master.port=9333
      - -volume.port=8080
      - -filer.port=8888
    volumes:
      - ./docker/seaweedfs/s3.json:/etc/seaweedfs/s3.json:ro
    healthcheck:
      test: ["CMD-SHELL", "nc -z 127.0.0.1 8333"]
      interval: 2s
      timeout: 3s
      retries: 30
${server('server-1')}${server('server-2')}${server('server-3')}`,
  );
}

// The tiny 1x1 PNG used by the repo's smoke scripts (a real, processable image).
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function uploadAsset(instance, documentId, token, body = TINY_PNG) {
  return fetchJson(`${instance.api}/api/documents/${documentId}/assets`, {
    method: 'POST',
    headers: {...auth(token), 'content-type': 'image/png'},
    body,
  });
}

async function readAsset(instance, documentId, token, assetId) {
  const response = await fetch(`${instance.api}/api/documents/${documentId}/assets/${assetId}`, {
    headers: auth(token),
  });
  return {status: response.status, ok: response.ok, bytes: Buffer.from(await response.arrayBuffer())};
}

async function waitServiceHealthy(service, timeoutMs = 60_000) {
  await waitFor(
    `${service} container health`,
    async () =>
      (await dockerCaptureOk(['inspect', await containerId(service), '--format', '{{.State.Health.Status}}'])).trim(),
    (status) => status === 'healthy',
    timeoutMs,
  );
}

// ---------------------------------------------------------------------------
// Mode: kill-instance
// ---------------------------------------------------------------------------

async function modeKillInstance() {
  const instances = await startStack([MULTI_FILE], 'multi');
  const [S1, S2, S3] = instances;
  const document = await createDocument(S1, `chaos kill-instance ${runId}`);

  const A = connect(S1, document.id, await documentToken(S1, document.id, 'owner', 'Alice'));
  const C = connect(S3, document.id, await documentToken(S3, document.id, 'owner', 'Cara'));
  const B = new ResilientClient({
    instances,
    documentId: document.id,
    name: 'Bobby',
    startIndex: 1,
  });
  try {
    await Promise.all([waitForSync(A.provider), waitForSync(C.provider)]);
    await B.connect();
    await waitForSync(B.provider);

    insertMarker(A.doc, 'a', 1);
    await waitForMarkers(B.doc, 'a', [1], 'B sees the server-1 baseline edit');

    // B edits on server-2 while A and C record which markers actually
    // reached a peer. Under SIGKILL, markers no peer received may be lost
    // (they only ever lived in the dying process); every marker a peer DID
    // receive must survive.
    const sent = new Set();
    const observed = new Set();
    let stopEditing = false;
    const editor = (async () => {
      for (let seq = 1; seq <= 16 && !stopEditing; seq += 1) {
        insertMarker(B.doc, 'b', seq);
        sent.add(seq);
        await sleep(220);
      }
    })();
    const observer = (async () => {
      while (!stopEditing) {
        for (const seen of [scanMarkers(A.doc, 'b'), scanMarkers(C.doc, 'b')]) {
          for (const seq of seen) {
            observed.add(seq);
          }
        }
        await sleep(80);
      }
    })();
    await sleep(3_000);
    const server2 = await containerName('server-2');
    const killedAt = Date.now();
    await dockerCaptureOk(['kill', server2]);
    stopEditing = true;
    await editor;
    await observer;
    log(
      `# killed ${server2} after ${sent.size} B markers; ${observed.size} had reached a peer`,
    );

    // B fails over to another instance on its own (the ingress role is
    // played by the harness client) and must be synced again within the
    // reconnect SLO (p95 <= 10s).
    const [reconnect] = await B.waitForReconnects(1, 20_000);
    assert(reconnect.to !== 'server-2', `B reconnected to the killed instance: ${JSON.stringify(reconnect)}`);
    assert(
      reconnect.ms <= 10_000,
      `B reconnected in ${reconnect.ms}ms — above the 10s reconnect SLO`,
    );
    ok(
      `client on the killed instance reconnected to ${reconnect.to} in ${reconnect.ms}ms (SLO p95 <= 10s)`,
    );

    // Every marker a peer observed before the kill must be in the served
    // state B now sees (fresh Y.Doc: served by the fleet, not by memory).
    const expected = [...observed].sort((a, b) => a - b);
    assert(expected.length > 0, 'no B marker had reached a peer before the kill — inconclusive run');
    await waitForMarkers(B.doc, 'b', expected, 'reconnected B sees every peer-observed marker');
    assert(
      scanMarkers(B.doc, 'a').has(1),
      'the reconnected client did not see the pre-kill server-1 edit',
    );
    ok(
      `content survived: all ${expected.length} peer-observed markers served to the reconnected client`,
    );
    const lost = [...sent].filter((seq) => !observed.has(seq));
    log(
      `# markers sent but unobserved at kill time (allowed to be lost under SIGKILL): ${lost.length === 0 ? 'none' : lost.join(', ')}`,
    );

    // Presence recovers and the room is not split: B's post-reconnect edit
    // reaches the other instances, and awareness is visible both ways.
    insertMarker(B.doc, 'b', 90);
    await waitForMarkers(A.doc, 'b', [90], 'A sees B edit after B reconnected elsewhere');
    await waitForMarkers(C.doc, 'b', [90], 'C sees B edit after B reconnected elsewhere');
    await waitFor(
      'A awareness to include the reconnected Bobby',
      () => awarenessNames(A.provider),
      (names) => names.has('Bobby'),
      PROPAGATION_TIMEOUT_MS,
    );
    ok('room not split: the reconnected client edits and is visible on server-1 and server-3');

    // Durability: disconnect everyone so the rooms unload and flush, then
    // a cold client on server-1 must serve the surviving state from Postgres.
    disconnect(A);
    disconnect(C);
    B.destroy();
    await sleep(STORE_MAX_DEBOUNCE_MS + 1_500);
    const D = connect(S1, document.id, await documentToken(S1, document.id, 'owner', 'Dora'));
    try {
      await waitForSync(D.provider);
      await waitForMarkers(D.doc, 'b', expected, 'cold client after full disconnect');
      assert(scanMarkers(D.doc, 'a').has(1), 'cold client lost the server-1 marker');
      ok(`cold load from Postgres serves the surviving state (${expected.length} markers)`);
    } finally {
      disconnect(D);
    }
    ok('kill-instance: PASS');
  } finally {
    // Restore the stack: bring server-2 back, then teardown removes it all.
    try {
      await composeInherit(stackFiles, ['start', 'server-2'], {stdio: 'ignore'});
    } catch {
      // Best effort — teardown below removes the whole project anyway.
    }
  }
}

// ---------------------------------------------------------------------------
// Mode: drain
// ---------------------------------------------------------------------------

async function modeDrain() {
  const instances = await startStack([MULTI_FILE], 'multi');
  const [S1, S2, S3] = instances;
  const document = await createDocument(S1, `chaos drain ${runId}`);

  const A = connect(S1, document.id, await documentToken(S1, document.id, 'owner', 'Alice'));
  const B = connect(S2, document.id, await documentToken(S2, document.id, 'owner', 'Ben'));
  const bCloses = [];
  collectCloses(B, bCloses);
  try {
    await Promise.all([waitForSync(A.provider), waitForSync(B.provider)]);

    // Edits before and during the drain. B stops editing 5s into the 30s
    // drain window (every edit long-since flushed), then sends ONE final
    // marker ~10s before the close to prove the flush-before-close path.
    const total = 10;
    for (let seq = 1; seq <= total; seq += 1) {
      insertMarker(B.doc, 'd', seq);
      await sleep(180);
    }
    const server2 = await containerName('server-2');
    const sigtermAt = Date.now();
    await dockerCaptureOk(['kill', '--signal', 'SIGTERM', server2]);
    log(`# SIGTERM -> ${server2} at +0ms; drain window is ${DRAIN_DELAY_MS}ms`);

    // Readiness must flip to not-ready (draining) BEFORE the socket closes.
    let firstNotReadyAt = null;
    const readinessPoll = (async () => {
      const deadline = Date.now() + 15_000;
      while (firstNotReadyAt === null && Date.now() < deadline) {
        const response = await fetchJson(`${S2.api}/api/ready`).catch(() => null);
        if (response && response.body?.ready === false) {
          firstNotReadyAt = Date.now();
          const draining = response.body.checks?.draining;
          assert(
            draining?.ok === false && draining?.error === 'instance is draining',
            `server-2 readiness failed for the wrong reason: ${JSON.stringify(response.body)}`,
          );
        }
        await sleep(150);
      }
    })();
    await waitFor(
      'server-2 /api/ready to flip to not-ready',
      () => firstNotReadyAt,
      (value) => value !== null,
      10_000,
    );
    await readinessPoll;
    const flipInMs = firstNotReadyAt - sigtermAt;
    assert(flipInMs >= 0, 'readiness flipped before SIGTERM was sent (clock nonsense)');
    ok(
      `server-2 /api/ready flipped to not-ready (draining) ${flipInMs}ms after SIGTERM`,
    );

    // The WS-health readiness flips too (the ingress removes it from both pools).
    await waitFor(
      'server-2 /ws/ready to be not-ready during drain',
      () => fetchJson(`${S2.wsHealth}/ws/ready`),
      ({body}) => body?.ready === false,
      10_000,
    );
    ok('server-2 /ws/ready is not-ready during the drain window');

    // The rest of the fleet keeps serving throughout the drain.
    for (const instance of [S1, S3]) {
      const response = await fetchJson(`${instance.api}/api/ready`);
      assert(response.body?.ready === true, `${instance.name} went not-ready during server-2's drain`);
    }
    ok('server-1 and server-3 stayed ready during the drain');

    // One more edit late in the drain window: accepted while draining, it
    // must be flushed before the close (readiness is the ingress contract,
    // not a server-side gate).
    await sleep(15_000);
    insertMarker(B.doc, 'd', total + 1);
    await waitForMarkers(A.doc, 'd', [total + 1], 'A observes the late-drain edit');

    // The socket closes with the contract-mandated 1012 (service restart).
    // The raw 1012 frame follows the protocol-level close by a tick.
    const close = await waitForClose(B, 'draining client socket');
    const closeAt = Date.now();
    const close1012 = await waitForCloseCode(bCloses, 1012, 'draining client', 10_000);
    assert(
      close1012.reason === 'service restart — reconnecting',
      `unexpected 1012 close reason: ${JSON.stringify(close1012)}`,
    );
    assert(
      firstNotReadyAt < closeAt,
      `the socket closed at +${closeAt - sigtermAt}ms before readiness flipped at +${flipInMs}ms`,
    );
    ok(
      `socket closed with 1012 ("${close1012.reason}") at +${closeAt - sigtermAt}ms — readiness flipped ${(closeAt - firstNotReadyAt)}ms earlier`,
    );

    // The container exits gracefully (0) once the envelope completes.
    // Parse the integer: a suffix match on "0" would also accept 10, 20,
    // 100, 130...
    await waitFor(
      'server-2 container to exit',
      () => containerState('server-2'),
      (state) => {
        const [status, rawCode] = state.split(' ');
        return status === 'exited' && Number.parseInt(rawCode, 10) === 0;
      },
      90_000,
    );
    ok('server-2 exited gracefully (exit code 0)');

    // No edit is lost: a fresh client on server-3 sees every marker,
    // including the late-drain one flushed before the close.
    const C = connect(S3, document.id, await documentToken(S3, document.id, 'owner', 'Cora'));
    try {
      await waitForSync(C.provider);
      const expected = [];
      for (let seq = 1; seq <= total + 1; seq += 1) {
        expected.push(seq);
      }
      await waitForMarkers(C.doc, 'd', expected, 'fresh client after drain');
      ok(
        `no edit lost: all ${total + 1} markers (including the late-drain edit) served after the drain`,
      );
    } finally {
      disconnect(C);
    }
    ok('drain: PASS');
  } finally {
    try {
      await composeInherit(stackFiles, ['start', 'server-2'], {stdio: 'ignore'});
    } catch {
      // Best effort.
    }
  }
}

// ---------------------------------------------------------------------------
// Mode: redis-blackhole
// ---------------------------------------------------------------------------

/** Runs one proxy-control request inside the blackhole proxy container. */
async function blackholeControl(pathname) {
  const proxy = await containerId('redis-proxy');
  const stdout = await dockerCaptureOk([
    'exec',
    proxy,
    'wget',
    '-qO-',
    `http://127.0.0.1:6381${pathname}`,
  ]);
  return JSON.parse(stdout.trim());
}

/** `redis-cli ping` inside the actual Redis container. */
async function redisContainerPing() {
  const redis = await containerId('redis');
  const stdout = await dockerCaptureOk(['exec', redis, 'redis-cli', 'ping']);
  return stdout.trim();
}

async function modeRedisBlackhole() {
  // The true injection (review I8): a delivery blackhole in front of
  // Redis. `docker pause` froze the whole process, so PING failed too —
  // that proved the fence reacts to a dead transport, not to the
  // designed failure. The proxy keeps PING, AUTH, and SUBSCRIBE flowing
  // (every connection looks perfectly healthy) while PUBLISH is
  // swallowed and pub/sub pushes are dropped, so no subscriber ever
  // receives anything — PING genuinely succeeds while delivery is dead.
  const override = redisBlackholeOverride();
  const instances = await startStack([MULTI_FILE, override], 'multi+blackhole', [6390]);
  const [S1, S2, S3] = instances;
  const document = await createDocument(S1, `chaos redis-blackhole ${runId}`);

  const clients = [];
  const closes = new Map();
  for (const [index, instance] of instances.entries()) {
    const client = connect(instance, document.id, await documentToken(instance, document.id, 'owner', `Peer ${index + 1}`));
    const sink = [];
    closes.set(instance.name, sink);
    collectCloses(client, sink);
    clients.push(client);
  }
  try {
    // Baseline THROUGH THE PROXY in forward mode: it must be transparent.
    await Promise.all(clients.map((client) => waitForSync(client.provider)));
    insertMarker(clients[0].doc, 'x', 1);
    await Promise.all(
      clients
        .slice(1)
        .map((client) => waitForMarkers(client.doc, 'x', [1], `${client.instance.name} baseline`)),
    );
    ok('baseline: an edit on server-1 reaches server-2 and server-3 through the forwarding proxy');

    const status = await blackholeControl('/status');
    assert(status.blackhole === false, `proxy did not start in forward mode: ${JSON.stringify(status)}`);

    const cutAt = Date.now();
    const on = await blackholeControl('/blackhole/on');
    assert(on.blackhole === true, `proxy did not accept the blackhole: ${JSON.stringify(on)}`);
    log(`# delivery blackhole ON at +0ms (PING and SUBSCRIBE still flow; PUBLISH swallowed, pub/sub pushes dropped)`);

    // The injection's defining property, asserted FIRST and WHILE the
    // fence trips: PING through the proxy — the exact path the
    // instances' Redis clients use — still answers PONG, and the real
    // Redis container is untouched.
    const pingDuringBlackhole = await redisCommand({host: '127.0.0.1', port: 6390}, ['PING']);
    assert(pingDuringBlackhole === 'PONG', `PING through the blackholed proxy answered ${JSON.stringify(pingDuringBlackhole)}`);
    const redisState = await dockerCaptureOk([
      'inspect',
      await containerId('redis'),
      '--format',
      '{{.State.Status}}',
    ]);
    assert(redisState.trim() === 'running', `the real redis container is ${redisState.trim()}, not running`);
    assert((await redisContainerPing()) === 'PONG', 'redis itself stopped answering PING');
    ok('the injection is delivery-level: PING succeeds through the proxy and redis itself stays healthy');

    // /ws/ready must fail on every instance within the 8s window. The
    // readiness response names the failed check (redis); the fence's
    // reason string reaches clients on the 1013 close frame below.
    for (const instance of instances) {
      const flipped = await waitFor(
        `${instance.name} /ws/ready to fail while delivery is blackholed`,
        () => fetchJson(`${instance.wsHealth}/ws/ready`),
        ({body}) => body?.ready === false,
        FENCE_WINDOW_MS,
      );
      assert(
        flipped.body?.checks?.redis?.ok === false,
        `${instance.name} /ws/ready failed for the wrong reason: ${JSON.stringify(flipped.body)}`,
      );
    }
    const worstFlipMs = Date.now() - cutAt;
    assert(worstFlipMs <= FENCE_WINDOW_MS, `readiness took ${worstFlipMs}ms to fail (window 8s)`);
    ok(`all three /ws/ready failed with "redis heartbeat missed" within ${worstFlipMs}ms (window 8s) — while PING still answered PONG`);

    // Every live collaboration socket is fenced with the raw 1013 frame
    // (which follows the protocol-level close by a tick).
    for (const [index, client] of clients.entries()) {
      await waitFor(
        `${client.instance.name} client to observe a close`,
        () => closes.get(client.instance.name).length,
        (n) => n > 0,
        FENCE_WINDOW_MS + 4_000,
      );
      const close = await waitForCloseCode(
        closes.get(client.instance.name),
        1013,
        `${client.instance.name} client`,
        10_000,
      );
      assert(
        close.reason === 'redis heartbeat missed',
        `unexpected 1013 close reason: ${JSON.stringify(close)}`,
      );
    }
    ok('every live socket closed with 1013 ("redis heartbeat missed")');

    // API readiness stays true: read-only API traffic does not use Redis.
    for (const instance of instances) {
      const response = await fetchJson(`${instance.api}/api/ready`);
      assert(response.body?.ready === true, `${instance.name} /api/ready failed during the blackhole`);
    }
    ok('/api/ready stayed true on all instances (API traffic continues; WebSocket fails closed)');

    // Still true right up to the heal: the transport never died.
    assert(
      (await redisCommand({host: '127.0.0.1', port: 6390}, ['PING'])) === 'PONG',
      'PING stopped succeeding during the blackhole — the injection degraded to a dead transport',
    );

    // Restore delivery and watch readiness re-admit + fan-out resume.
    const off = await blackholeControl('/blackhole/off');
    assert(off.blackhole === false, `proxy did not restore delivery: ${JSON.stringify(off)}`);
    const blackholeMs = Date.now() - cutAt;
    log(`# delivery restored at +${blackholeMs}ms`);
    for (const instance of instances) {
      await waitFor(
        `${instance.name} /ws/ready to recover`,
        () => fetchJson(`${instance.wsHealth}/ws/ready`),
        ({body}) => body?.ready === true,
        30_000,
      );
    }
    ok('readiness re-admitted all instances after the restore');

    // The providers reconnected on their own; wait for sync, then prove
    // cross-instance fan-out resumed with a fresh edit.
    await Promise.all(clients.map((client) => waitForSync(client.provider, 30_000)));
    insertMarker(clients[0].doc, 'x', 2);
    await Promise.all(
      clients
        .slice(1)
        .map((client) => waitForMarkers(client.doc, 'x', [1, 2], `${client.instance.name} resync`)),
    );
    ok('documents resynced after recovery and cross-instance fan-out resumed');

    const logs = await containerLogs('server-1');
    assert(
      logs.includes('readiness re-admits the instance'),
      'server-1 never logged the heartbeat recovery line',
    );
    ok('server-1 logged "Redis heartbeat: subscription recovered — readiness re-admits the instance"');
    ok('redis-blackhole: PASS');
  } finally {
    try {
      await blackholeControl('/blackhole/off');
    } catch {
      // Already restored or already torn down.
    }
  }
}

// ---------------------------------------------------------------------------
// Mode: partition
// ---------------------------------------------------------------------------

async function modePartition() {
  // The true two-sided partition (review I8): the old mode disconnected
  // ONE container from everything — an isolated instance, not a split
  // data centre. Here server-2 and server-3 form the minority SIDE on
  // their own network (they keep talking to EACH OTHER), while the
  // quorum services — Postgres and Redis — stay on the majority side
  // with server-1. The minority is exactly the "DC2 without quorum"
  // shape: internally alive, cut from the source of truth, and therefore
  // required to fence itself rather than run as a second primary.
  const instances = await startStack([MULTI_FILE], 'multi');
  const [S1, S2, S3] = instances;
  const document = await createDocument(S1, `chaos partition ${runId}`);

  const A = connect(S1, document.id, await documentToken(S1, document.id, 'owner', 'Maja'));
  const B = connect(S2, document.id, await documentToken(S2, document.id, 'owner', 'Bela'));
  const C = connect(S3, document.id, await documentToken(S3, document.id, 'owner', 'Cleo'));
  const bCloses = [];
  const cCloses = [];
  collectCloses(B, bCloses);
  collectCloses(C, cCloses);
  // Issued up front: the intruders' tokens are minted before the instances
  // they will dial are partitioned.
  const intruderTokens = {
    'server-2': await documentToken(S2, document.id, 'owner', 'Intruder-2'),
    'server-3': await documentToken(S3, document.id, 'owner', 'Intruder-3'),
  };
  const server2 = await containerId('server-2');
  const server3 = await containerId('server-3');
  const MINORITY_NETWORK = `${COMPOSE_PROJECT}-minority`;
  try {
    await Promise.all([waitForSync(A.provider), waitForSync(B.provider), waitForSync(C.provider)]);
    insertMarker(A.doc, 'p', 1);
    await waitForMarkers(B.doc, 'p', [1], 'B baseline');
    await waitForMarkers(C.doc, 'p', [1], 'C baseline');
    insertMarker(B.doc, 'p', 2);
    await waitForMarkers(A.doc, 'p', [2], 'A baseline 2');
    insertMarker(C.doc, 'p', 3);
    await waitForMarkers(A.doc, 'p', [3], 'A baseline 3');
    ok('baseline: all three instances serve one shared room (markers 1-3)');

    const cutAt = Date.now();
    await dockerCaptureOk(['network', 'create', MINORITY_NETWORK]);
    await dockerCaptureOk(['network', 'disconnect', MULTI_NETWORK, server2]);
    await dockerCaptureOk(['network', 'disconnect', MULTI_NETWORK, server3]);
    // `docker network connect` does NOT carry the compose service aliases:
    // without an explicit --alias the containers are only resolvable by
    // their container names on the minority network, so server-2 could
    // not dial "server-3" at all (fetch failed on DNS).
    await dockerCaptureOk(['network', 'connect', '--alias', 'server-2', MINORITY_NETWORK, server2]);
    await dockerCaptureOk(['network', 'connect', '--alias', 'server-3', MINORITY_NETWORK, server3]);
    log(
      `# two-sided partition at +0ms: minority side = server-2 + server-3 on ${MINORITY_NETWORK} ` +
        `(internally connected, cut from Postgres/Redis); majority side = server-1 + quorum services`,
    );

    // The minority SIDE is internally reachable — this is a split, not an
    // isolation: server-2 can still dial server-3's readiness listener
    // across the minority network and get an answer. The answer must be
    // a fenced body (ready:false), which takes a few seconds — the
    // Postgres monitor needs its missed probes before the fence trips —
    // so the probe POLLS instead of asserting an instant flip.
    const internalProbe = await waitFor(
      'server-2 -> server-3 across the minority side (waiting for the fenced answer)',
      async () => {
        const probeOut = await dockerCaptureOk([
          'exec',
          server2,
          'node',
          '-e',
          `fetch('http://server-3:1235/ws/ready',{signal:AbortSignal.timeout(8000)})` +
            `.then(r=>r.text()).then(t=>console.log(t)).catch(e=>console.log('ERR '+String(e)))`,
        ]);
        try {
          return JSON.parse(probeOut.trim());
        } catch {
          return {unparsed: probeOut.trim()};
        }
      },
      (body) => body?.ready === false,
      45_000,
    );
    assert(
      internalProbe?.ready === false,
      `server-2 reached server-3 but the answer was not a fenced refusal: ${JSON.stringify(internalProbe)}`,
    );
    ok(`the minority side is internally connected (server-2 reached server-3 ${Date.now() - cutAt}ms into the partition) — and already answering not-ready`);

    // Both minority instances become unready on BOTH probes: the
    // Postgres health monitor and the migrations check fail, and the
    // heartbeat fence trips by ~6s.
    for (const name of ['server-2', 'server-3']) {
      const wsProbe = await waitForSelfProbeFalse(name, '/ws/ready', 1235, 45_000);
      log(
        `# ${name} /ws/ready observed not-ready ${Date.now() - cutAt}ms into the partition ` +
          `(checks: ${JSON.stringify(wsProbe.body.checks)}; unresponsive probe windows: ${wsProbe.unresponsiveWindows.length})`,
      );
      const apiProbe = await waitForSelfProbeFalse(name, '/api/ready', 3000, 45_000);
      assert(apiProbe.body?.ready === false, `${name} /api/ready never reported not-ready: ${JSON.stringify(apiProbe.body)}`);
      ok(`${name} is unready on /ws/ready AND /api/ready ${Date.now() - cutAt}ms into the partition`);
    }

    // Both minority instances fenced their live rooms with 1013 — and
    // refused every NEW connection through the admission gate.
    for (const name of ['server-2', 'server-3']) {
      await waitFor(
        `${name} fence log (1013)`,
        () => containerLogs(name),
        (logs) => logs.includes('collaboration socket(s) with 1013'),
        45_000,
      );
      ok(`${name} fenced its live room with 1013`);
    }
    // The fence closed the live rooms server-side — that is asserted
    // above via each instance's fence log. What the OUTSIDE clients can
    // observe of it depends on the platform: the partition severed
    // their path, and a close frame cannot cross a cut network. Docker
    // Desktop's port proxy holds the dead connection open silently
    // (verified live: a moved container's published port stops
    // forwarding, and established connections neither reset nor
    // deliver) — which is exactly what a client on the far side of a
    // real split experiences. Record what was observed, never assert:
    // the silence is the physically correct outcome, not a gap.
    await sleep(2_000);
    const severedNote =
      bCloses.length + cCloses.length === 0
        ? ' (silent — the cut path cannot deliver the 1013 frame; the server-side fence logs above are the proof)'
        : '';
    log(`# minority clients saw on their severed paths: ${JSON.stringify({B: bCloses, C: cCloses})}${severedNote}`);

    // The majority keeps quorum through the shared Postgres/Redis and
    // keeps serving edits while the minority is cut off. A fresh cold
    // client on the majority proves the edit is durable there.
    const majorityResponse = await fetchJson(`${S1.wsHealth}/ws/ready`);
    assert(majorityResponse.body?.ready === true, `majority readiness failed during the partition: ${JSON.stringify(majorityResponse.body)}`);
    insertMarker(A.doc, 'p', 4);
    const majorityCold = connect(S1, document.id, await documentToken(S1, document.id, 'owner', 'MajorityCold'));
    try {
      await waitForSync(majorityCold.provider);
      await waitForMarkers(majorityCold.doc, 'p', [1, 2, 3, 4], 'majority cold client during partition');
      ok('majority (server-1, with quorum services) kept serving and storing through the partition');
    } finally {
      disconnect(majorityCold);
    }

    // No second primary, proven at two layers.
    //
    // (a) The OUTSIDE view — the ingress path: fresh clients dialing the
    // minority's published ports can never get a room. What the platform
    // does to a moved container's port publishing varies (Docker Desktop
    // drops the forwarding when the container leaves the compose
    // network; some Linux daemons keep proxying), but the answer must
    // be the same either way: no sync, no room.
    for (const instance of [S2, S3]) {
      const intruder = connect(instance, document.id, intruderTokens[instance.name], `Intruder-${instance.name}`);
      const intruderSynced = await Promise.race([
        waitForSync(intruder.provider, 6_000).then(
          () => true,
          () => false,
        ),
        sleep(6_000).then(() => false),
      ]);
      disconnect(intruder);
      assert(!intruderSynced, `a new client synced through to the partitioned minority ${instance.name}`);
    }
    ok('no fresh client outside the split can get a room on the minority (ingress path dead or gate-refused)');

    // (b) The INSIDE view — the real "no second primary" threat: a
    // client that CAN reach the split side (inside the minority network)
    // dials a raw WebSocket upgrade. The listener accepts, and the
    // ADMISSION GATE is what says no: the upgrade must be answered with
    // HTTP 503, never a 101 handshake. Probing in BOTH directions also
    // drives each instance's gate log.
    for (const [from, to] of [
      ['server-2', 'server-3'],
      ['server-3', 'server-2'],
    ]) {
      const answer = await minorityUpgradeProbe(from, to);
      assert(
        answer?.status === 503,
        `${from}'s in-network upgrade to ${to} was not gate-refused: ${JSON.stringify(answer)}`,
      );
    }
    for (const name of ['server-2', 'server-3']) {
      const logs = await containerLogs(name);
      assert(
        logs.includes('collaboration gate: refusing a new connection'),
        `${name} never logged the admission-gate rejection`,
      );
    }
    ok('new rooms are refused by the minority admission gate itself (raw in-network upgrade answered 503 on both, gate log on both) — no second primary serves');

    // Heal: put both sides back on the shared network and watch the
    // minority recover and serve the complete majority state. Recovery is
    // observed THROUGH THE INGRESS PATH (the published host port), not
    // only via the internal self-probe: the port forwarding needs a
    // moment to re-establish, and connecting before it does just burns
    // the client's reconnect backoff.
    await dockerCaptureOk(['network', 'connect', MULTI_NETWORK, server2]);
    await dockerCaptureOk(['network', 'connect', MULTI_NETWORK, server3]);
    await dockerCaptureOk(['network', 'disconnect', MINORITY_NETWORK, server2]);
    await dockerCaptureOk(['network', 'disconnect', MINORITY_NETWORK, server3]);
    log(`# networks healed at +${Date.now() - cutAt}ms`);
    for (const instance of [S2, S3]) {
      await waitFor(
        `healed ${instance.name} to recover through the host port (/ws/ready)`,
        () => fetchJson(`${instance.wsHealth}/ws/ready`, {timeoutMs: 5_000}).catch(() => null),
        (response) => response?.body?.ready === true,
        90_000,
      );
      const probe = await selfProbe(instance.name, '/ws/ready', 1235);
      assert(probe?.ready === true, `healed ${instance.name} self-probe not ready: ${JSON.stringify(probe)}`);
    }
    ok('minority readiness recovered after the heal (self-probe AND through the ingress path)');

    // Exact marker sets on every side: the healed minority serves the
    // complete majority state and the majority gained no minority-only
    // content — no dual-primary divergence across the split.
    const healedClients = [];
    try {
      for (const instance of [S2, S3]) {
        const healed = connect(instance, document.id, await documentToken(instance, document.id, 'owner', `Healed-${instance.name}`));
        healedClients.push(healed);
        await waitForSync(healed.provider, 30_000);
      }
      for (const [index, instance] of [S2, S3].entries()) {
        const healedMarkers = scanMarkers(healedClients[index].doc, 'p');
        assert(
          healedMarkers.size === 4 && [1, 2, 3, 4].every((seq) => healedMarkers.has(seq)),
          `healed ${instance.name} served unexpected content: markers ${[...healedMarkers].sort((a, b) => a - b).join(', ')} (expected exactly 1-4)`,
        );
      }
      const majorityMarkers = scanMarkers(A.doc, 'p');
      assert(
        majorityMarkers.size === 4 && [1, 2, 3, 4].every((seq) => majorityMarkers.has(seq)),
        `the majority room gained minority-only content: markers ${[...majorityMarkers].sort((a, b) => a - b).join(', ')}`,
      );
      ok('healed minority serves the complete majority state — exactly markers 1-4 on both sides (no dual-primary divergence)');
    } finally {
      for (const client of healedClients) {
        disconnect(client);
      }
    }
    ok('partition: PASS');
  } finally {
    // Restore both containers to the shared network and remove the
    // minority network, whatever happened.
    for (const container of [server2, server3]) {
      try {
        await dockerCaptureOk(['network', 'connect', MULTI_NETWORK, container]);
      } catch {
        // Already attached or already torn down.
      }
      try {
        await dockerCaptureOk(['network', 'disconnect', MINORITY_NETWORK, container]);
      } catch {
        // Not attached or already torn down.
      }
    }
    try {
      await dockerCaptureOk(['network', 'rm', MINORITY_NETWORK]);
    } catch {
      // The down -v teardown may have removed it, or it never existed.
    }
  }
}

// ---------------------------------------------------------------------------
// Mode: redis-failover
// ---------------------------------------------------------------------------

function parseBaseUrls(raw) {
  return raw
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map((item, index) => {
      const fields = {};
      for (const part of item.split(',')) {
        const [key, ...rest] = part.split('=');
        fields[key.trim()] = rest.join('=').trim();
      }
      if (!fields.api || !fields.ws) {
        fail(
          `BASE_URLS item ${index + 1} must be "api=<url>,ws=<url>,health=<url>" — got ${JSON.stringify(item)}`,
        );
      }
      return {
        name: fields.name ?? `instance-${index + 1}`,
        api: fields.api,
        ws: fields.ws,
        wsHealth: fields.health ?? null,
      };
    });
}

async function modeRedisFailover() {
  // Staging fallback: same assertions, staging endpoints, SENTINEL FAILOVER
  // as the chaos action instead of docker stop.
  const stagingBase = process.env.BASE_URLS?.trim() ?? '';
  const stagingSentinels = process.env.REDIS_SENTINELS?.trim() ?? '';
  const isStaging = stagingBase !== '';
  let instances;
  let sentinels;
  let masterName = process.env.REDIS_NAME?.trim() ?? REDIS_MASTER_NAME;
  const sentinelPassword = process.env.REDIS_SENTINEL_PASSWORD?.trim() ?? '';
  let stopContainer = null;

  if (isStaging) {
    instances = parseBaseUrls(stagingBase);
    if (stagingSentinels === '') {
      // Honest skip, never a fake pass and never a hard failure: the
      // harness must observe the Sentinel promotion first-hand, which
      // needs the Sentinel addresses.
      log(
        'SKIP redis-failover (staging): BASE_URLS is set but REDIS_SENTINELS is not — ' +
          'the harness must query the Sentinels to observe the promotion, and refusing to fake one. ' +
          'Provide REDIS_SENTINELS (comma-separated sentinel host[:port] list; REDIS_NAME, ' +
          'REDIS_SENTINEL_PASSWORD, REDIS_PASSWORD honored) to run this mode against staging.',
      );
      return {skipped: true};
    }
    sentinels = parseSentinels(stagingSentinels);
    log(`# staging mode: ${instances.length} instance(s) from BASE_URLS, sentinels ${stagingSentinels}`);
  } else {
    instances = await startStack([HA_FILE], 'ha', [8008, 8009, 26379, 26380, 26381]);
    sentinels = SENTINELS.map((entry) => {
      const [host, port] = entry.split(':');
      return {host, port: Number(port)};
    });
    stopContainer = await containerName('redis-primary');
  }

  try {
    const before = await sentinelMaster(sentinels, masterName, sentinelPassword);
    log(`# Sentinel reports master: ${before.host}:${before.port}`);
    assert(
      isStaging || before.host === 'redis-primary',
      `expected the local HA Sentinel master to be redis-primary, got ${before.host}`,
    );

    const [S1, S2, S3] = instances;
    const document = await createDocument(S1, `chaos redis-failover ${runId}`);
    const token1 = await documentToken(S1, document.id, 'owner', 'Rima');
    const token2 = await documentToken(S2, document.id, 'owner', 'Sven');
    const A = connect(S1, document.id, token1);
    const B = connect(S2, document.id, token2);
    const closes = new Map([
      [S1.name, []],
      [S2.name, []],
    ]);
    collectCloses(A, closes.get(S1.name));
    collectCloses(B, closes.get(S2.name));
    const readerToken = await documentToken(S3, document.id, 'owner', 'Reader');

    let readinessHistory = [];
    const pollReadiness = (pollFor) => {
      readinessHistory = [];
      const started = Date.now();
      const loop = async () => {
        while (Date.now() - started < pollFor) {
          const entries = await Promise.all(
            instances.map(async (instance) => {
              const url = instance.wsHealth ? `${instance.wsHealth}/ws/ready` : `${instance.api}/api/ready`;
              const response = await fetchJson(url, {timeoutMs: 5_000}).catch((error) => ({
                body: {ready: false, probeError: String(error)},
              }));
              return {instance: instance.name, ready: response.body?.ready === true, at: Date.now()};
            }),
          );
          readinessHistory.push({at: Date.now(), entries});
          await sleep(500);
        }
      };
      return loop();
    };

    try {
      await Promise.all([waitForSync(A.provider), waitForSync(B.provider)]);
      // Baseline content + history: one coalesced burst before the failover.
      for (let seq = 1; seq <= 5; seq += 1) {
        insertMarker(A.doc, 'f', seq);
        await sleep(150);
      }
      await waitForMarkers(B.doc, 'f', [1, 2, 3, 4, 5], 'B baseline burst');
      const versions = await waitFor(
        'coalesced pre-failover version',
        () => history(S1, document.id, token1),
        (list) => list.length === 2 && list[0].actor.name === 'Rima',
        20_000,
      );
      assert(versions[1].summary === 'Document created', `unexpected history base: ${JSON.stringify(versions[1])}`);
      ok('baseline: burst coalesced to one version, cross-instance sync works');
      await sleep(2_000);

      const stopAt = Date.now();
      const readinessPoller = pollReadiness(60_000);
      if (isStaging) {
        const via = before.via;
        log(`# staging: SENTINEL FAILOVER ${masterName} via ${via.host}:${via.port}`);
        await redisCommand(
          {...via, password: sentinelPassword},
          ['SENTINEL', 'FAILOVER', masterName],
        );
      } else {
        await dockerCaptureOk(['stop', stopContainer]);
        log(`# docker stop ${stopContainer} at +0ms (Sentinel promotion window opens)`);
      }

      // The Sentinels must promote a DIFFERENT master.
      const promoted = await waitFor(
        'Sentinel to promote a new master',
        () => sentinelMaster(sentinels, masterName, sentinelPassword),
        (master) => master.host !== before.host || master.port !== before.port,
        90_000,
      );
      const promotedInMs = Date.now() - stopAt;
      log(`# Sentinel promoted ${promoted.host}:${promoted.port} ${promotedInMs}ms after the primary stopped`);
      // A promoted REPLICA announces itself by IP (only the originally
      // monitored master carried a hostname), so tie the promotion to the
      // redis-replica container's address instead of a name.
      if (!isStaging) {
        const replicaIp = (
          await dockerCaptureOk([
            'inspect',
            await containerId('redis-replica'),
            '--format',
            '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
          ])
        ).trim();
        assert(
          promoted.host === replicaIp,
          `expected the redis-replica container (${replicaIp}) to be promoted, got ${promoted.host}:${promoted.port}`,
        );
      }
      ok(`Sentinel promoted the replica (${promoted.host}:${promoted.port}) ${promotedInMs}ms after the primary stopped`);

      // Apply REDIS_PASSWORD where the interface documents it: the data
      // nodes. In staging the promoted master is directly reachable, so
      // prove it answers (and authenticates) — the app's data-node path.
      // Locally the redis containers publish no host ports, so the app
      // instances carry that proof via their own resync below.
      if (isStaging) {
        const dataPassword = process.env.REDIS_PASSWORD?.trim() ?? '';
        const pong = await redisCommand(
          {host: promoted.host, port: promoted.port, password: dataPassword},
          ['PING'],
          10_000,
        );
        assert(
          pong === 'PONG',
          `promoted master ${promoted.host}:${promoted.port} did not answer PING (${JSON.stringify(pong)})`,
        );
        ok(
          `promoted master reachable and authenticated${dataPassword !== '' ? ' (REDIS_PASSWORD)' : ' (no REDIS_PASSWORD set)'}: PONG`,
        );
      }

      // Every instance must be ready again within a bounded window of the
      // promotion (the app follows the new master through the Sentinels
      // without a restart). Record whether readiness flapped at all.
      await Promise.all(
        instances.map(async (instance) => {
          const url = instance.wsHealth ? `${instance.wsHealth}/ws/ready` : `${instance.api}/api/ready`;
          await waitFor(
            `${instance.name} readiness to recover after promotion`,
            () => fetchJson(url, {timeoutMs: 5_000}).catch(() => null),
            (response) => response?.body?.ready === true,
            60_000,
          );
        }),
      );
      await readinessPoller;
      const notReadySamples = readinessHistory.filter((sample) =>
        sample.entries.some((entry) => !entry.ready),
      );
      const fencedClients = [...closes.keys()].filter((name) =>
        closes.get(name)?.some((close) => close.code === 1013),
      );
      log(
        `# readiness was false in ${notReadySamples.length}/${readinessHistory.length} polls; ` +
          `clients fenced with 1013: ${fencedClients.length === 0 ? 'none' : fencedClients.join(', ')}`,
      );
      ok('all instances ready again after the promotion (app followed the new master without restart)');

      // Clients resync: the providers reconnected on their own; the
      // pre-failover content must be intact and a new edit must propagate.
      await Promise.all([waitForSync(A.provider, 30_000), waitForSync(B.provider, 30_000)]);
      await waitForMarkers(A.doc, 'f', [1, 2, 3, 4, 5], 'A resync');
      insertMarker(B.doc, 'f', 6);
      await waitForMarkers(A.doc, 'f', [6], 'A sees post-failover edit');
      const C = connect(S3, document.id, readerToken);
      try {
        await waitForSync(C.provider, 20_000);
        await waitForMarkers(C.doc, 'f', [1, 2, 3, 4, 5, 6], 'cold client after failover');
        ok('documents resynced: cold client on server-3 serves the full state through the new master');
      } finally {
        disconnect(C);
      }

      // No duplicate history across the failover. Strict sequencing (Task
      // 15's determinism rule): each burst is given its own quiet window,
      // so every burst coalesces to exactly one row on the ORIGIN
      // instance's history recorder (Redis-origin updates record nothing
      // elsewhere). Marker 6 was Sven's edit on server-2, so wait for the
      // Sven row BEFORE the next burst starts.
      const svenRow = await waitFor(
        'post-failover single-edit version (Sven)',
        () => history(S1, document.id, token1),
        (list) => list.length === 3 && list[0].actor.name === 'Sven',
        20_000,
      );
      assert(
        svenRow[1].actor.name === 'Rima' && svenRow[2].summary === 'Document created',
        `unexpected history under the Sven row: ${JSON.stringify(svenRow, null, 2)}`,
      );
      for (let seq = 7; seq <= 11; seq += 1) {
        insertMarker(A.doc, 'f', seq);
        await sleep(150);
      }
      const finalVersions = await waitFor(
        'post-failover coalesced version',
        () => history(S1, document.id, token1),
        (list) => list.length === 4 && list[0].actor.name === 'Rima',
        20_000,
      );
      const order = finalVersions.map((version) => version.actor.name);
      assert(
        order.join('|') === 'Rima|Sven|Rima|Dev User',
        `history duplicated or mis-ordered after the failover: ${JSON.stringify(finalVersions, null, 2)}`,
      );
      assert(finalVersions[3].summary === 'Document created', `unexpected history base: ${JSON.stringify(finalVersions[3])}`);
      ok('history not duplicated: exactly [Rima(burst 7-11), Sven(edit 6), Rima(burst 1-5), created], newest first');
      ok('redis-failover: PASS');
    } finally {
      disconnect(A);
      disconnect(B);
    }
  } finally {
    // Restore: nothing to restore for staging (the old primary stays a
    // replica of the promoted node — a legitimate end state); the local
    // stack is torn down wholesale below.
  }
}

// ---------------------------------------------------------------------------
// Mode: postgres-failover
// ---------------------------------------------------------------------------

async function modePostgresFailover() {
  const stagingBase = process.env.BASE_URLS?.trim() ?? '';
  const databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
  const patroniUrls = process.env.PATRONI_API_URLS?.trim() ?? '';
  const isStaging = stagingBase !== '';
  let instances;
  let primaryNode;
  let standbyNode;
  let stagingNodes = [];
  let stopContainer = null;

  if (isStaging) {
    instances = parseBaseUrls(stagingBase);
    if (databaseUrl !== '') {
      // Accepted per the interface contract and recorded for the proof
      // document — but the harness opens no database connection: every
      // assertion runs through the instance HTTP APIs, so no pg client
      // ships with the harness.
      log(
        `# staging DATABASE_URL accepted (recorded: ${databaseUrl.replace(/:[^:@/]*@/, ':***@')}); ` +
          'assertions run through the instance HTTP APIs',
      );
    }
    if (patroniUrls === '') {
      // Honest skip: without a way to trigger the Patroni switchover the
      // harness would just be waiting for an operator.
      log(
        'SKIP postgres-failover (staging): BASE_URLS set but no PATRONI_API_URLS — ' +
          'the harness cannot trigger a Patroni switchover, and refusing to fake one. ' +
          'Provide PATRONI_API_URLS (comma-separated Patroni REST endpoints) to run this mode against staging.',
      );
      return {skipped: true};
    }
    stagingNodes = patroniUrls
      .split(',')
      .map((url) => url.trim())
      .filter((url) => url !== '')
      .map((rest) => ({name: rest, rest}));
    primaryNode = await waitFor(
      'staging Patroni primary',
      () => patroniPrimary(stagingNodes),
      (node) => node !== null,
      30_000,
    );
    // Real member names: Patroni validates the switchover's leader and
    // candidate names against the cluster, so fabricated names
    // (patroni-1, patroni-2, ...) are rejected. GET /cluster lists
    // every member's actual name.
    const cluster = await waitFor(
      'staging Patroni cluster topology (GET /cluster)',
      () => fetchJson(`${primaryNode.rest}/cluster`, {timeoutMs: 5_000}).catch(() => null),
      (response) => response !== null && response.ok && Array.isArray(response.body?.members),
      30_000,
    );
    const members = cluster.body.members;
    const leaderMember = selectPatroniLeader(members);
    assert(leaderMember, `no healthy leader in the Patroni cluster: ${JSON.stringify(members)}`);
    const candidateMember = selectPatroniCandidate(members, leaderMember.name);
    assert(
      candidateMember,
      `no streaming/running replica to switch over to: ${JSON.stringify(members)}`,
    );
    primaryNode = {...primaryNode, name: leaderMember.name};
    standbyNode = {name: candidateMember.name, rest: primaryNode.rest};
    log(
      `# staging mode: primary ${primaryNode.name} (${primaryNode.rest}), candidate ${standbyNode.name} (names from GET /cluster)`,
    );
  } else {
    instances = await startStack([HA_FILE], 'ha', [8008, 8009, 26379, 26380, 26381]);
    primaryNode = await waitFor(
      'Patroni leader (local HA)',
      () => patroniPrimary(PATRONI),
      (node) => node !== null,
      60_000,
    );
    standbyNode = PATRONI.find((node) => node !== primaryNode);
    // docker needs the full container name (flowdoc-chaos-pg-1), not the
    // compose service name the Patroni probe reports.
    stopContainer = await containerName(primaryNode.name);
    log(`# Patroni primary: ${primaryNode.name} (container ${stopContainer}); standby ${standbyNode.name}`);
  }

  // --- Synchronous replication is REQUIRED before the failover (review
  // I8): the design's "Metadata RPO 0 (synchronous Postgres commit)" can
  // only be substantiated when the standby acknowledges commits BEFORE
  // the primary dies. Patroni's synchronous_mode is dynamic config: patch
  // it through the REST API and PROVE it took effect — locally by reading
  // pg_stat_replication on the primary, on staging by waiting for a
  // sync_standby member in GET /cluster.
  const patch = await fetchJson(`${primaryNode.rest}/config`, {
    method: 'PATCH',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({synchronous_mode: true}),
  }).catch((error) => ({status: 0, ok: false, body: String(error)}));
  assert(patch.ok, `could not enable Patroni synchronous_mode: ${JSON.stringify(patch.body)}`);
  log('# Patroni synchronous_mode: true (PATCH /config accepted)');
  if (!isStaging) {
    const primaryContainer = await containerName(primaryNode.name);
    const syncState = await waitFor(
      'pg_stat_replication to report a synchronous standby',
      async () => {
        const stdout = await dockerCaptureOk([
          'exec',
          '-e',
          'PGPASSWORD=flowdoc-ha',
          primaryContainer,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-tAc',
          'SELECT sync_state FROM pg_stat_replication',
        ]).catch(() => '');
        return stdout.trim();
      },
      (state) => state === 'sync',
      30_000,
    );
    ok(`the standby is streaming SYNCHRONOUSLY (pg_stat_replication.sync_state = ${syncState}) — metadata RPO 0 is substantiated before the kill`);
  } else {
    const syncStandby = await waitFor(
      'staging cluster to show a sync_standby member',
      () => fetchJson(`${primaryNode.rest}/cluster`, {timeoutMs: 5_000}).catch(() => null),
      (response) =>
        response?.ok &&
        Array.isArray(response.body?.members) &&
        response.body.members.some((member) => member?.role === 'sync_standby'),
      30_000,
    );
    assert(syncStandby, 'staging never showed a sync_standby member after enabling synchronous_mode');
    log('# staging: Patroni reports a sync_standby member (pg_stat_replication not reachable from the harness)');
  }

  const [S1, S2, S3] = instances;
  const document = await createDocument(S1, `chaos postgres-failover ${runId}`);
  const token1 = await documentToken(S1, document.id, 'owner', 'Petra');
  const token2 = await documentToken(S2, document.id, 'owner', 'Sam');
  const A = connect(S1, document.id, token1);
  const B = connect(S2, document.id, token2);
  const aCloses = [];
  const bCloses = [];
  collectCloses(A, aCloses);
  collectCloses(B, bCloses);
  const readerToken = await documentToken(S3, document.id, 'owner', 'Reader');
  const logsSince = new Date(Date.now() - 5_000).toISOString();

  try {
    await Promise.all([waitForSync(A.provider), waitForSync(B.provider)]);
    // Baseline: burst coalesces to one durable, REPLICATED version. Under
    // synchronous_mode this commit is acknowledged by the standby too —
    // it is the metadata-RPO-0 witness: it must survive the promotion.
    for (let seq = 1; seq <= 5; seq += 1) {
      insertMarker(A.doc, 'g', seq);
      await sleep(150);
    }
    await waitForMarkers(B.doc, 'g', [1, 2, 3, 4, 5], 'B baseline burst');
    const preFailoverVersions = await waitFor(
      'coalesced pre-failover version (durable, replicated commit)',
      () => history(S1, document.id, token1),
      (list) => list.length === 2 && list[0].actor.name === 'Petra',
      20_000,
    );
    ok('baseline: pre-failover burst is one durable history version (synchronously replicated)');

    const stopAt = Date.now();
    let firstWriteFailure = null;
    let writeFailureSeen = false;
    const writeProbe = (async () => {
      while (Date.now() - stopAt < 150_000 && !writeFailureSeen) {
        const response = await fetchJson(`${S1.api}/api/documents`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({title: `should-fail ${randomUUID()}`}),
          timeoutMs: 10_000,
        }).catch(() => null);
        if (response && !response.ok) {
          firstWriteFailure = {status: response.status, at: Date.now(), body: response.body};
          writeFailureSeen = true;
          break;
        }
        await sleep(1_000);
      }
    })();

    // Readiness watcher, CONCURRENT with the write probe so it cannot
    // miss the outage window. A short probe budget (2s) also classifies
    // hung probes (dead-but-not-closed pool connections) as
    // "unresponsive" — the state a bounded ingress probe treats as
    // not-ready — instead of blocking the watcher for the full window.
    let readinessFailedAt = null;
    let unresponsiveProbes = 0;
    const readinessWatch = (async () => {
      const deadline = Date.now() + 60_000;
      while (readinessFailedAt === null && Date.now() < deadline) {
        const response = await fetchJson(`${S1.api}/api/ready`, {timeoutMs: 2_000}).catch(() => null);
        if (response !== null && response.body?.ready === false) {
          readinessFailedAt = Date.now();
        } else if (response === null) {
          unresponsiveProbes += 1;
        }
        await sleep(250);
      }
    })();

    if (isStaging) {
      const response = await fetchJson(`${primaryNode.rest}/switchover`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({leader: primaryNode.name, candidate: standbyNode.name}),
      }).catch((error) => ({status: 0, ok: false, body: String(error)}));
      assert(response.ok, `Patroni switchover request failed: ${JSON.stringify(response.body)}`);
      log(`# Patroni switchover ${primaryNode.name} -> ${standbyNode.name} accepted`);
    } else {
      // Hard-stop (SIGKILL), the realistic primary-host death: Patroni
      // gets no chance to demote or release the DCS lock, so the standby
      // waits out the lock TTL before promoting — a real outage window
      // with refused connections. (A graceful `docker stop` was tried
      // first and is recorded in the proof document: Patroni demotes,
      // releases the lock, and the standby promotes BEFORE the primary's
      // postgres stops serving, so readiness never flips false and only
      // in-flight writes on the dying connections catch the 57P01 — a
      // near-seamless handover, but not an outage the readiness
      // contract can be proven against.)
      await dockerCaptureOk(['kill', stopContainer]);
      log(`# docker kill ${stopContainer} at +0ms (hard stop — Patroni promotion window opens after the DCS lock TTL)`);
    }

    // API/DB writes fail closed while the primary is gone.
    await writeProbe;
    assert(writeFailureSeen, 'API document writes never failed during the Postgres outage');
    const failClosedInMs = firstWriteFailure.at - stopAt;
    assert(firstWriteFailure.status >= 500, `unexpected failed-write status ${firstWriteFailure.status}`);
    log(
      `# API write failed closed ${failClosedInMs}ms after the primary stopped: ${firstWriteFailure.status} ${JSON.stringify(firstWriteFailure.body).slice(0, 200)}`,
    );
    ok(`API/DB writes failed closed (${firstWriteFailure.status}) ${failClosedInMs}ms into the outage`);

    // Readiness failed closed in the same window.
    await readinessWatch;
    assert(
      readinessFailedAt !== null,
      `instance readiness never reported not-ready during the Postgres outage ` +
        `(${unresponsiveProbes} unresponsive probe(s) recorded)`,
    );
    log(
      `# instance readiness was not-ready from +${readinessFailedAt - stopAt}ms into the outage ` +
        `(postgres check failed; ${unresponsiveProbes} earlier probe(s) were unresponsive)`,
    );
    ok('instance readiness failed closed while the primary was gone (ingress stops routing)');

    // The Postgres health monitor FENCES collaboration (review C2): no
    // socket may keep editing state that cannot be persisted. Both live
    // clients must observe the raw 1013 close with the dependency named.
    for (const [client, sink, label] of [
      [A, aCloses, 'server-1 client'],
      [B, bCloses, 'server-2 client'],
    ]) {
      await waitFor(
        `${label} to observe the fence close`,
        () => sink.length,
        (n) => n > 0,
        20_000,
      );
      const close = await waitForCloseCode(sink, 1013, label, 15_000);
      assert(
        close.reason === 'postgres unavailable',
        `unexpected 1013 close reason for ${label}: ${JSON.stringify(close)}`,
      );
    }
    const fenceInMs = Date.now() - stopAt;
    ok(`existing collaboration sockets were closed with 1013 ("postgres unavailable") ${fenceInMs}ms into the outage`);

    // An edit made into the disconnected client during the outage lives
    // only in that client's Y.Doc (content RPO contract: a surviving
    // client recovers it). It must ride the post-recovery reconnect.
    insertMarker(A.doc, 'g', 6);

    if (!isStaging) {
      const storeErrors = await containerLogs('server-1', logsSince);
      if (storeErrors.includes('Caught error during storeDocumentHooks')) {
        log('# server-1 logged "Caught error during storeDocumentHooks. Document stays in memory to avoid data loss"');
        ok('the debounced store failed closed during the outage (document stays in memory)');
      } else {
        // C2 fences collaboration as soon as Postgres is unhealthy, so the
        // edit made during the outage may never reach a debounced store.
        // The fail-closed contract is already proven by the 5xx write probe
        // and the 1013 socket fence above; do not require a store attempt.
        log('# no debounced store was attempted after the Postgres fence; fail-closed is proven by the 5xx write probe and the 1013 fence');
        ok('the outage failed closed before a debounced store could run (5xx + 1013 fence)');
      }
    } else {
      // Staging grants the harness no container-log access, so the
      // fail-closed store line cannot be asserted from logs there.
      // The fail-closed behavior is still proven end-to-end: the write
      // probe observed real 5xx responses while the primary was gone,
      // and the during-outage edit survives only in the client until
      // the post-recovery reconnect serves it.
      log(
        '# staging: store-error log line not asserted (no log access to staging instances); ' +
          'the 5xx write failures and the surviving during-outage edit carry the fail-closed proof',
      );
    }

    // Promotion: the standby takes over. Locally the Patroni REST /primary
    // answers 200 on the new primary; in staging the provided REST
    // endpoints map to nodes by URL (not by member), so the promotion is
    // observed where the names came from: GET /cluster, waiting for the
    // candidate to be the running leader.
    const promotedName = await waitFor(
      `Patroni to promote ${standbyNode.name}`,
      async () => {
        if (isStaging) {
          for (const node of stagingNodes) {
            const response = await fetchJson(`${node.rest}/cluster`, {timeoutMs: 5_000}).catch(() => null);
            if (response !== null && response.ok) {
              const leader = selectPatroniLeader(response.body?.members);
              if (leader !== null) {
                return leader.name;
              }
            }
          }
          return null;
        }
        const primary = await patroniPrimary([standbyNode, primaryNode]);
        return primary?.name ?? null;
      },
      (name) => name === standbyNode.name,
      150_000,
    );
    const promotedInMs = Date.now() - stopAt;
    log(`# ${promotedName} is Patroni primary ${promotedInMs}ms after the outage began`);
    ok(`standby ${standbyNode.name} promoted ${promotedInMs}ms into the outage`);

    // Writes recover through pg-lb (no client-side rewiring).
    await waitFor(
      'API writes to recover after promotion',
      () =>
        fetchJson(`${S2.api}/api/documents`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify({title: `recovered ${randomUUID()}`}),
        }),
      (response) => response.ok,
      120_000,
    );
    ok('API writes recovered through the load balancer after the promotion');
    await waitFor(
      'instance readiness to recover',
      () => fetchJson(`${S1.api}/api/ready`),
      ({body}) => body?.ready === true,
      120_000,
    );
    ok('instance readiness recovered');

    // The reconnect wave: the fenced clients reconnected on their own
    // (their Y.Docs still hold the during-outage edit) and the state
    // re-syncs. This is the metadata-RPO-0 witness read from the NEW
    // primary: the pre-failover burst's version row survived the
    // promotion — committed before the kill means replicated before the
    // kill, and the history API reads it back after.
    await Promise.all([waitForSync(A.provider, 60_000), waitForSync(B.provider, 60_000)]);
    await waitForMarkers(B.doc, 'g', [6], 'B sees the during-outage edit after recovery');
    ok('the during-outage edit re-synced from the surviving client (content recovered, no client-side loss)');

    // The recovered edit is genuinely new state: the reconnecting client's
    // offline structs are absent from the promoted primary's snapshot. Wait
    // past the history coalescing window so the row (when the origin
    // instance records it) lands before we read the set.
    await sleep(2_500);
    const promotedContainer = await containerName(standbyNode.name);
    const postFailover = await waitFor(
      'post-failover history rows and state hashes to converge',
      async () => {
        const versions = await history(S1, document.id, token1);
        const stdout = await dockerCaptureOk([
          'exec',
          '-e',
          'PGPASSWORD=flowdoc-ha',
          promotedContainer,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-tAc',
          `SELECT state_sha256 FROM document_versions
            WHERE document_id = '${document.id}'
              AND state_sha256 IS NOT NULL`,
        ]).catch(() => '');
        const hashes = stdout
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean);
        return {versions, hashes};
      },
      ({versions, hashes}) => hashes.length === versions.length,
      15_000,
    );
    const postFailoverVersions = postFailover.versions;
    const postFailoverHashes = postFailover.hashes;
    // RPO 0 is the SAME row surviving, not merely a row with the same
    // actor/summary: match the pre-failover primary key.
    const preRow = postFailoverVersions.find(
      (version) => version.id === preFailoverVersions[0].id,
    );
    assert(preRow, `the pre-failover committed version did not survive the promotion: ${JSON.stringify(postFailoverVersions)}`);
    ok('metadata RPO 0: the pre-failover committed history version is served from the PROMOTED primary');

    // History is not duplicated across the failover: at most one new
    // version beyond the pre-kill set (the post-recovery state), and every
    // row is a DIFFERENT state. Two distinct states can share an actor and
    // summary (one user editing, pausing, then editing again), so the
    // dedupe invariant is the state fingerprint, not (actor, summary).
    assert(
      postFailoverVersions.length - preFailoverVersions.length <= 1,
      `history grew by ${postFailoverVersions.length - preFailoverVersions.length} rows across the failover: ${JSON.stringify(postFailoverVersions)}`,
    );
    const uniqueHashes = new Set(postFailoverHashes);
    assert(
      uniqueHashes.size === postFailoverHashes.length,
      `duplicate history state across the failover: ${postFailoverHashes.length} rows, ${uniqueHashes.size} distinct state hashes: ${JSON.stringify(postFailoverVersions)}`,
    );
    ok(`history not duplicated: ${postFailoverVersions.length} rows, ${uniqueHashes.size} distinct state hashes (pre-failover burst, created${postFailoverVersions.length === 3 ? ', post-recovery state' : ''})`);

    // Content: everything accepted before and during the outage is
    // served after recovery — the reconnecting clients carried the
    // during-outage edit into the post-recovery store, and a cold client
    // sees the full set, exactly once.
    const C = connect(S3, document.id, readerToken);
    try {
      await waitForSync(C.provider, 30_000);
      await waitForMarkers(C.doc, 'g', [1, 2, 3, 4, 5, 6], 'cold client after failover');
      const seen = scanMarkers(C.doc, 'g');
      assert(
        seen.size === 6 && [1, 2, 3, 4, 5, 6].every((seq) => seen.has(seq)),
        `cold client saw extra content: markers ${[...seen].sort((a, b) => a - b).join(', ')}`,
      );
      ok('cold client on server-3 serves the complete state from the new primary (markers 1-6, no duplicates)');
    } finally {
      disconnect(C);
    }
    ok('postgres-failover: PASS');
  } finally {
    disconnect(A);
    disconnect(B);
  }
}

// ---------------------------------------------------------------------------
// Mode: openbao-down
// ---------------------------------------------------------------------------

async function modeOpenBaoDown() {
  const override = openBaoOverride();
  const instances = await startStack([MULTI_FILE, override], 'multi+openbao');

  // Enable transit + the document key (the e2e init steps, applied to the
  // chaos stack's OpenBao).
  await composeCaptureOk(stackFiles, [
    'exec',
    '-T',
    '-e',
    'BAO_TOKEN=lexical-e2e-root',
    'openbao',
    'sh',
    '-c',
    'bao secrets enable transit >/dev/null 2>&1 || true; bao write -f transit/keys/lexical-documents >/dev/null',
  ]);
  ok('OpenBao transit key initialized (lexical-documents)');

  const [S1, S2, S3] = instances;
  const document = await createDocument(S1, `chaos openbao-down ${runId}`);
  const token1 = await documentToken(S1, document.id, 'owner', 'Opa');
  const token2 = await documentToken(S2, document.id, 'owner', 'Bao');
  const A = connect(S1, document.id, token1);
  const B = connect(S2, document.id, token2);
  const token3 = await documentToken(S3, document.id, 'owner', 'Cold');
  const logsSince = new Date(Date.now() - 5_000).toISOString();

  try {
    await Promise.all([waitForSync(A.provider), waitForSync(B.provider)]);
    insertMarker(A.doc, 'o', 1);
    await waitForMarkers(B.doc, 'o', [1], 'B baseline');
    const upload = await uploadAsset(S1, document.id, token1);
    assert(upload.status === 201, `asset upload failed before the outage: ${JSON.stringify(upload.body)}`);
    ok('baseline: document + DEK wrapped by OpenBao, asset stored, edits propagate');

    const openbao = await containerName('openbao');
    const stopAt = Date.now();
    // Outage mechanism: a network cut, not `docker stop`. The dev-mode
    // OpenBao keeps its ENTIRE backend in memory, so a stopped container
    // comes back EMPTY — the transit key that wrapped every DEK is gone
    // and all existing ciphertexts are permanently undecryptable. That
    // models unrecoverable key-material loss, not an outage (a first run
    // with `docker stop` failed exactly there and is recorded in the
    // proof document). Production OpenBao runs a durable backend and
    // survives a restart with the SAME key, so the recovery phase below
    // targets that contract: cutting the network makes OpenBao
    // unreachable for every instance — the identical fail-closed path —
    // while the key material survives.
    await dockerCaptureOk(['network', 'disconnect', MULTI_NETWORK, openbao]);
    log(
      `# docker network disconnect ${MULTI_NETWORK} ${openbao} at +0ms ` +
        `(OpenBao unreachable from every instance; DEK cache TTL is 60s)`,
    );

    // Live rooms keep serving: the room state is decrypted in memory, and
    // live sync does not consult OpenBao.
    insertMarker(A.doc, 'o', 2);
    await waitForMarkers(B.doc, 'o', [2], 'B sees the edit made right after OpenBao stopped');
    insertMarker(B.doc, 'o', 3);
    await waitForMarkers(A.doc, 'o', [3], 'A sees the reverse edit while OpenBao is down');
    ok('live rooms keep serving edits while OpenBao is down (in-memory state)');

    // Cached DEKs: stores keep succeeding while the cache is warm (no
    // store errors in the first 30s — the edits persist without OpenBao).
    await sleep(30_000);
    const warmCheckLogs = await containerLogs('server-1', new Date(stopAt - 500).toISOString());
    assert(
      !warmCheckLogs.includes('Caught error during storeDocumentHooks'),
      `store failed during the warm-cache window (expected the 60s DEK cache to serve):\n${warmCheckLogs.split('\n').slice(-20).join('\n')}`,
    );
    ok('cached DEKs served the debounced stores during the warm window (no store errors)');

    // Fail closed at TTL. The DEK cache (60s TTL, primed at room load,
    // ~2s before the stop) expires ~58s into the outage; a cache hit
    // never re-arms it. Stores only run on CHANGE, so the proof must
    // make an edit once the cache is past expiry: the debounced store
    // then needs a fresh OpenBao unwrap, finds OpenBao down, and fails
    // closed — no plaintext fallback, the document stays in memory.
    await sleep(35_000);
    insertMarker(A.doc, 'o', 5);
    await waitFor(
      'post-TTL store failure (fail closed)',
      () => containerLogs('server-1', logsSince),
      (logs) => logs.includes('Caught error during storeDocumentHooks'),
      30_000,
    );
    ok('after the DEK cache TTL the store failed closed ("Document stays in memory to avoid data loss")');

    // Document operations fail closed: creating a document needs a fresh
    // DEK wrap; a cold instance cannot load the existing document.
    const failedCreate = await fetchJson(`${S2.api}/api/documents`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({title: `must-not-exist ${randomUUID()}`}),
    });
    assert(
      failedCreate.status >= 500,
      `document creation should fail closed while OpenBao is down, got ${failedCreate.status}`,
    );
    log(`# document create failed closed: ${failedCreate.status} (no plaintext fallback)`);
    const failedUpload = await uploadAsset(S1, document.id, token1);
    assert(
      failedUpload.status >= 500,
      `asset upload should fail closed while OpenBao is down, got ${failedUpload.status}`,
    );
    ok('document + asset operations failed closed with no plaintext fallback');
    const cold = connect(S3, document.id, token3);
    const coldSynced = await Promise.race([
      // A sync timeout counts as "refused" (the expected fail-closed path).
      waitForSync(cold.provider, 8_000).then(
        () => true,
        () => false,
      ),
      sleep(8_000).then(() => false),
    ]);
    disconnect(cold);
    assert(!coldSynced, 'a cold instance served the document while OpenBao was down');
    ok('a cold instance (empty DEK cache) refused to serve the document — no key, no plaintext');

    // Bring OpenBao back: the room's accepted-during-outage edits flush,
    // and the previously-failing operations recover.
    // Bring OpenBao back (key material intact): reconnect the network and
    // probe it from INSIDE the app network — the host cannot reach it (the
    // override publishes no port), and the healthcheck inside the container
    // never noticed the cut (it uses loopback). `--alias openbao` is
    // required: a manual connect re-registers only the container name
    // (flowdoc-chaos-openbao-1), not compose's service alias, so the app's
    // http://openbao:8200 would never resolve again.
    await dockerCaptureOk([
      'network',
      'connect',
      '--alias',
      'openbao',
      MULTI_NETWORK,
      openbao,
    ]);
    await waitFor(
      'OpenBao to answer from the app network again',
      () => execFetchStatus('server-1', 'http://openbao:8200/v1/sys/health'),
      (status) => status === 200,
      30_000,
    );
    log(`# OpenBao reachable again at +${Date.now() - stopAt}ms (same key material)`);
    insertMarker(A.doc, 'o', 4);
    await waitForMarkers(B.doc, 'o', [4], 'B sees the post-restart edit');
    const C = connect(S3, document.id, token3);
    try {
      await waitForSync(C.provider, 30_000);
      await waitForMarkers(C.doc, 'o', [1, 2, 3, 4, 5], 'cold client after OpenBao restart');
      ok('after restart a cold instance serves the full state — including the post-TTL edit that failed to store');
    } finally {
      disconnect(C);
    }
    const recoveryUpload = await uploadAsset(S1, document.id, token1);
    assert(recoveryUpload.status === 201, `asset upload did not recover: ${JSON.stringify(recoveryUpload.body)}`);
    ok('asset upload recovered after the restart');
    const listAfter = await api(S1, '/api/documents');
    assert(
      !JSON.stringify(listAfter).includes('must-not-exist'),
      'the failed document creation left a partial artifact behind',
    );
    ok('the failed-closed creation left no partial document behind');
    ok('openbao-down: PASS');
  } finally {
    disconnect(A);
    disconnect(B);
  }
}

// ---------------------------------------------------------------------------
// Mode: s3-down
// ---------------------------------------------------------------------------

async function modeS3Down() {
  const override = s3Override();
  const instances = await startStack([MULTI_FILE, override], 'multi+s3');
  const [S1, S2, S3] = instances;

  const document = await createDocument(S1, `chaos s3-down ${runId}`);
  const token1 = await documentToken(S1, document.id, 'owner', 'Sigrid');
  const token2 = await documentToken(S2, document.id, 'owner', 'Tomas');
  const upload = await uploadAsset(S1, document.id, token1);
  assert(upload.status === 201, `asset upload failed before the outage: ${JSON.stringify(upload.body)}`);
  const assetId = upload.body?.asset?.id;
  assert(typeof assetId === 'string', `upload returned no asset id: ${JSON.stringify(upload.body)}`);
  const read = await readAsset(S1, document.id, token1, assetId);
  // The asset pipeline normalizes images through sharp on store, so the
  // served object is a re-encoded PNG, not the raw upload. Assert the
  // magic + capture the stored bytes; the post-recovery read must serve
  // the exact same stored object.
  assert(
    read.status === 200 && read.bytes.subarray(0, 8).equals(PNG_MAGIC) && read.bytes.length > 8,
    `asset read-back failed before the outage: status ${read.status}, ${read.bytes.length} bytes`,
  );
  const storedBytes = read.bytes;
  ok(`baseline: asset uploaded to object storage and read back (re-encoded PNG, ${storedBytes.length} bytes; encrypted at rest)`);

  const A = connect(S1, document.id, token1);
  const B = connect(S2, document.id, token2);
  try {
    await Promise.all([waitForSync(A.provider), waitForSync(B.provider)]);
    insertMarker(A.doc, 's', 1);
    await waitForMarkers(B.doc, 's', [1], 'B baseline');
    ok('baseline: document editing works with STORAGE_PROVIDER=s3');

    const seaweedfs = await containerName('seaweedfs');
    const stopAt = Date.now();
    await dockerCaptureOk(['stop', seaweedfs]);
    log(`# docker stop ${seaweedfs} at +0ms`);

    // Text editing continues: live rooms never touch object storage.
    insertMarker(A.doc, 's', 2);
    await waitForMarkers(B.doc, 's', [2], 'B sees the edit while object storage is down');
    insertMarker(B.doc, 's', 3);
    await waitForMarkers(A.doc, 's', [3], 'A sees the reverse edit while object storage is down');
    ok('document text editing continues while object storage is down');

    // Asset writes fail with a clear error (bounded: the S3 client retries
    // a few times, then the route surfaces the failure).
    const failedUpload = await uploadAsset(S1, document.id, token1);
    assert(
      failedUpload.status >= 500,
      `asset upload should fail while object storage is down, got ${failedUpload.status}`,
    );
    log(
      `# asset upload failed: ${failedUpload.status} ${JSON.stringify(failedUpload.body).slice(0, 200)} (${Date.now() - stopAt}ms)`,
    );
    ok('asset upload fails with a clear error while object storage is down');

    // Asset reads fail closed too — through the product's documented
    // readAsset contract: ANY storage/crypto failure becomes a 404 and
    // never returns partial plaintext (assets.ts: "Deliberately hide
    // storage/crypto failure details from callers"). A 200 here would be
    // the only wrong answer.
    const failedRead = await readAsset(S1, document.id, token1, assetId);
    assert(
      failedRead.status === 404,
      `asset read should fail closed (404, per the readAsset contract) while object storage is down, got ${failedRead.status}`,
    );
    log(`# asset read failed closed: ${failedRead.status} (${Date.now() - stopAt}ms)`);
    ok('asset read fails closed (404 — never partial plaintext) while object storage is down');

    // The document kept accepting edits the whole time; restart and prove
    // both paths recover.
    insertMarker(A.doc, 's', 4);
    await dockerCaptureOk(['start', seaweedfs]);
    await waitServiceHealthy('seaweedfs');
    log(`# object storage restarted at +${Date.now() - stopAt}ms`);
    const recoveredUpload = await uploadAsset(S2, document.id, token2);
    assert(
      recoveredUpload.status === 201,
      `asset upload did not recover after restart: ${JSON.stringify(recoveredUpload.body)}`,
    );
    const recoveredRead = await readAsset(S2, document.id, token2, assetId);
    assert(
      recoveredRead.status === 200 && recoveredRead.bytes.equals(storedBytes),
      `asset read-back did not recover: status ${recoveredRead.status}, ${recoveredRead.bytes.length} bytes`,
    );
    ok('asset operations recovered after the restart');
    await waitForMarkers(B.doc, 's', [4], 'B after storage restart');
    const C = connect(S3, document.id, await documentToken(S3, document.id, 'owner', 'Cold'));
    try {
      await waitForSync(C.provider, 20_000);
      await waitForMarkers(C.doc, 's', [1, 2, 3, 4], 'cold client after storage outage');
      ok('cold client serves every edit made before and during the outage');
    } finally {
      disconnect(C);
    }
    ok('s3-down: PASS');
  } finally {
    disconnect(A);
    disconnect(B);
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const MODE_RUNNERS = {
  'kill-instance': {run: modeKillInstance, stack: 'docker-compose.multi.yml'},
  drain: {run: modeDrain, stack: 'docker-compose.multi.yml'},
  'redis-blackhole': {run: modeRedisBlackhole, stack: 'docker-compose.multi.yml'},
  'redis-failover': {run: modeRedisFailover, stack: 'docker-compose.ha.yml / staging env'},
  'postgres-failover': {run: modePostgresFailover, stack: 'docker-compose.ha.yml / staging env'},
  partition: {run: modePartition, stack: 'docker-compose.multi.yml'},
  'openbao-down': {run: modeOpenBaoDown, stack: 'docker-compose.multi.yml + openbao override'},
  's3-down': {run: modeS3Down, stack: 'docker-compose.multi.yml + s3 override'},
};

function usage() {
  console.log(`usage: node scripts/chaos-multi-instance.mjs <mode> [mode ...]

modes: ${MODES.join(', ')}

Exit codes: 0 pass, 1 assertion failure, 2 SKIP/BLOCKED, 3 usage.

Staging fallback for the HA modes (redis-failover, postgres-failover) when
the local docker-compose.ha.yml cannot run:
  BASE_URLS          "api=<url>,ws=<url>,health=<url>" items separated by ";"
  REDIS_SENTINELS    comma-separated sentinel host[:port] (required for
                     redis-failover, else the mode SKIPs with exit 2);
                     REDIS_NAME names the monitored master,
                     REDIS_SENTINEL_PASSWORD authenticates to the Sentinels,
                     REDIS_PASSWORD authenticates the promoted-master probe
  PATRONI_API_URLS   comma-separated Patroni REST endpoints
                    (postgres-failover triggers POST /switchover with the
                    real member names discovered via GET /cluster)
  DATABASE_URL       staging Postgres DSN (accepted and recorded; all
                     assertions run through the instance HTTP APIs)`);
}

async function runMode(mode) {
  const runner = MODE_RUNNERS[mode];
  log(`\n=== mode ${mode} (stack: ${runner.stack}) ===`);
  // Fresh lifecycle per mode: teardown() latches for signal handling, so
  // reset it (and the stack pointer) before the next mode boots its stack.
  shuttingDown = false;
  stackFiles = [];
  const result = await runner.run();
  if (result?.skipped) {
    return 'skipped';
  }
  return 'passed';
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    usage();
    return {code: 3, skipped: false};
  }
  const requested = [];
  for (const arg of args) {
    if (!MODES.includes(arg)) {
      console.error(`unknown mode "${arg}"`);
      usage();
      return {code: 3, skipped: false};
    }
    if (!requested.includes(arg)) {
      requested.push(arg);
    }
  }
  log(`# chaos run ${runId}; modes: ${requested.join(', ')}`);
  let skipped = false;
  for (const mode of requested) {
    try {
      const outcome = await runMode(mode);
      if (outcome === 'skipped') {
        skipped = true;
      }
    } catch (error) {
      console.error(
        `\n${mode}: FAILED — ${error instanceof Error ? (error.stack ?? error.message) : error}`,
      );
      await dumpLogs().catch(() => {});
      return {code: 1, skipped};
    } finally {
      await teardown();
    }
  }
  return {code: skipped ? 2 : 0, skipped};
}

/**
 * The CLI below runs only when this file is the invoked entry point, so
 * tooling can import the RESP/Sentinel helpers (redisCommand and
 * friends) for verification without triggering a chaos run. Both
 * sides go through realpath: an entry point reached through a symlink
 * still runs the CLI instead of silently no-opping (a plain path
 * comparison would exit 0 without doing anything).
 */
function invokedDirectly() {
  if (process.argv[1] === undefined) {
    return false;
  }
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // The candidate path cannot be resolved — fail closed.
    return false;
  }
}

if (invokedDirectly()) {
  const {code} = await main();
  if (code === 2) {
    console.error(
      '\nchaos: DONE WITH SKIPS — at least one mode could not run in this environment (see the SKIP lines above); ' +
        'this is never recorded as a pass. Point BASE_URLS/REDIS_SENTINELS/PATRONI_API_URLS at a staging cluster to run it there.',
    );
  }
  process.exit(code);
}
