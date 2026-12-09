#!/usr/bin/env node
/**
 * Multi-instance functional proof harness (Task 15).
 *
 * Brings up the three-instance FlowDoc stack from docker-compose.multi.yml
 * (Postgres + Redis + server-1/2/3, per-run JWT issuer), then drives the
 * functional matrix against the instances directly. This stack deliberately
 * has no ingress, so every no-affinity claim is asserted against a named
 * instance:
 *
 *   1. cross-instance sync     — an edit made on server-1 reaches a client
 *                                on server-2, and an edit on server-2
 *                                reaches server-1 (Redis fan-out, Task 8);
 *   2. awareness fan-out       — each client sees the other's awareness
 *                                state across instances;
 *   3. reconnect + persistence — a fresh client on server-3 sees every edit
 *                                after both writers disconnected (Postgres
 *                                is the source of truth);
 *   4. initial peer sync      — server-2 serves an edit server-1 has NOT
 *                                persisted yet: the harness connects the
 *                                second client inside the 1s store-debounce
 *                                window, so only the Redis initial state
 *                                exchange can carry the edit (Task 8's
 *                                awaitInitialSync, exercised end to end);
 *   5. lifecycle eviction     — DELETE on server-1 closes the live rooms on
 *                                server-1 AND server-2 (Task 10's Postgres
 *                                LISTEN/NOTIFY bridge) and any new
 *                                connection is rejected everywhere;
 *   6. history                 — a burst of five rapid edits coalesces into
 *                                ONE version (Task 6), and the history list
 *                                is newest-first, i.e. ordered by the
 *                                per-document version_seq, across two
 *                                writer instances.
 *
 * Tokens are minted once by this harness with a per-run Ed25519 issuer; the
 * generated Compose override mounts its public key into all three instances,
 * so any token verifies everywhere. The shared Postgres still makes the
 * document itself visible to all three.
 *
 * The script is itself the test: `npm run test:multi` starts the stack,
 * prints one `ok` line per proof, and always tears the stack down in
 * `finally`. On any failure it dumps `docker compose logs` and exits
 * non-zero. The compose project is isolated (`-p flowdoc-multi-e2e`).
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import process from 'node:process';

import {HocuspocusProvider} from '@hocuspocus/provider';
import * as Y from 'yjs';

import {createTokenIssuer} from './lib/token-issuer.mjs';
import {ownerToken, writeAuthOverride} from './lib/harness-auth.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// Fixed project name so the run is isolated from the dev stacks and from
// the Task 16 chaos scripts, and so `down -v` in `finally` removes exactly
// what `up` created.
const COMPOSE_PROJECT = 'flowdoc-multi-e2e';
const COMPOSE_FILE = 'docker-compose.multi.yml';
const AUTH_OVERRIDE = path.join(ROOT, '.superpowers', `multi-instance-auth-${process.pid}.yml`);
const COMPOSE = ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, '-f', AUTH_OVERRIDE];

// One per-run issuer: every instance verifies the same public key, so a
// token minted here works on any instance (and the harness never calls the
// removed dev-token route).
const issuer = await createTokenIssuer({audience: 'flowdoc-multi'});
const setupToken = await ownerToken(issuer);

// The published host-port triples from docker-compose.multi.yml. The API,
// collaboration WebSocket, and WS health listeners are addressed directly:
// no ingress sits in front, which is what makes the routing claims real.
const INSTANCES = [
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
const [SERVER_1, SERVER_2, SERVER_3] = INSTANCES;

// Every client writes into the same shared Y.Text, exactly like the repo's
// collab smoke. Yjs syncs any shared type; the block-level history summary
// is not under test here.
const SHARED_TEXT = 'multi-e2e';

const READY_TIMEOUT_MS = 30_000;
const SYNC_TIMEOUT_MS = 15_000;
const PROPAGATION_TIMEOUT_MS = 10_000;
const CLOSE_TIMEOUT_MS = 15_000;
const REJECTION_TIMEOUT_MS = 10_000;
const HISTORY_TIMEOUT_MS = 20_000;
// The collaboration server stores with a 1s debounce. To prove the initial
// peer sync carries an UNSAVED edit, the second client must be created (and
// server-2's room load therefore started) inside that window; the early
// 800ms construction bound fails fast, and the decisive guard after the
// first sync requires the served time itself to land before the flush.
const STORE_DEBOUNCE_MS = 1_000;
const UNSAVED_WINDOW_MS = 800;
// The coalescing flush fires 1.5s after the last edit; history assertions
// poll until the row is visible, and the burst spacing keeps every burst in
// its own coalescing window.
const ROOM_UNLOAD_DELAY_MS = 2_000;

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
const providers = new Set();
let shuttingDown = false;

function log(line) {
  console.log(line);
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    // stdio: 'inherit' by default (like e2e-run.mjs): docker compose build
    // progress and errors must be visible, and an unread pipe would also
    // deadlock a long build once its buffer fills.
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

function compose(args, options = {}) {
  return run('docker', [...COMPOSE, ...args], options);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Polls `read` until `predicate` holds, then returns its value. The timeout
 * error carries the last observed value so a failed matrix step shows the
 * actual state, not just "timed out".
 */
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
  return {status: response.status, ok: response.ok, body: parsed};
}

/**
 * Calls an instance's API and fails loudly on a non-2xx response, with the
 * instance name, the request, and the body in the message.
 */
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

/** Mints a document token with the per-run issuer (valid on every instance). */
async function documentToken(instance, documentId, role = 'owner', name = 'Multi e2e') {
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
    headers: {...auth(setupToken), 'content-type': 'application/json'},
    body: JSON.stringify({title}),
  });
  const document = created?.document;
  if (typeof document?.id !== 'string') {
    throw new Error(`Create on ${instance.name} returned no id: ${JSON.stringify(document)}`);
  }
  return document;
}

function connect(instance, documentId, token) {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: instance.ws,
    name: documentId,
    document: doc,
    token,
  });
  providers.add(provider);
  return {doc, provider};
}

function disconnect({provider}) {
  providers.delete(provider);
  provider.destroy();
}

async function destroyAll() {
  for (const provider of [...providers]) {
    providers.delete(provider);
    try {
      provider.destroy();
    } catch {
      // A provider already torn down by its own reconnect flow is fine.
    }
  }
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
 * Waits for the first sync and returns the shared text AS SERVED at that
 * moment. Reading inside the synced callback (before any further await)
 * captures the initial state the room delivered, which is exactly what the
 * initial-peer-sync proof needs.
 */
async function syncAndCapture(provider, doc, timeoutMs = SYNC_TIMEOUT_MS) {
  await waitForSync(provider, timeoutMs);
  return sharedText(doc);
}

function waitForText(doc, label, expected, timeoutMs = PROPAGATION_TIMEOUT_MS) {
  return waitFor(
    label,
    () => sharedText(doc),
    (text) => expected.every((fragment) => text.includes(fragment)),
    timeoutMs,
  );
}

/**
 * Resolves with the close event the server sent. The eviction path closes
 * the protocol connection with Hocuspocus's Reset Connection message, so
 * the reason pins the close to the eviction rather than to a transport drop.
 */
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

/** Resolves when the server refuses the connection (authenticationFailed). */
function waitForRejection(provider, label, timeoutMs = REJECTION_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.off('authenticationFailed', onRejected);
      reject(new Error(`${label}: connection was not rejected`));
    }, timeoutMs);
    const onRejected = ({reason}) => {
      clearTimeout(timer);
      provider.off('authenticationFailed', onRejected);
      resolve(reason);
    };
    provider.on('authenticationFailed', onRejected);
  });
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

async function history(instance, documentId, token) {
  const body = await api(instance, `/api/documents/${documentId}/history`, {
    headers: auth(token),
  });
  return body.versions;
}

// ---------------------------------------------------------------------------
// Stack lifecycle
// ---------------------------------------------------------------------------

async function startStack() {
  log(`# stack: docker compose project "${COMPOSE_PROJECT}"`);
  writeAuthOverride(AUTH_OVERRIDE, issuer);

  // Best-effort cleanup of a previous crashed run of THIS project (it holds
  // the published host ports). A missing project exits 0 anyway.
  try {
    await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Nothing was running.
  }

  // --build guarantees the tested image matches the working tree; --wait
  // holds until the image healthchecks (/api/health) pass, and
  // --wait-timeout bounds a boot that never becomes healthy.
  await compose([
    'up',
    '-d',
    '--build',
    '--wait',
    '--wait-timeout',
    '300',
  ]);

  for (const instance of INSTANCES) {
    // /api/ready covers Postgres, migrations, and the Redis heartbeat for
    // the API surface; /ws/ready is the collaboration-side readiness the
    // ingress would use. Both must be green on all three instances before
    // a single collaboration claim is made.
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
}

async function dumpLogs() {
  try {
    await compose(['logs', '--no-color', '--timestamps', '--tail', '300']);
  } catch {
    // Best effort: the log dump must never mask the actual failure.
  }
}

async function teardown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await destroyAll();
  try {
    await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Best effort: teardown must not mask the test result.
  }
  issuer.cleanup();
  rmSync(AUTH_OVERRIDE, {force: true});
}

process.once('SIGINT', () => {
  void teardown().finally(() => process.exit(130));
});
process.once('SIGTERM', () => {
  void teardown().finally(() => process.exit(143));
});

// ---------------------------------------------------------------------------
// Matrix section 1: sync, awareness, and reconnect across instances
// ---------------------------------------------------------------------------

async function proveCrossInstanceSync() {
  const document = await createDocument(
    SERVER_1,
    `Multi-instance e2e sync ${runId}`,
  );
  const tokenA = await documentToken(SERVER_1, document.id, 'owner', 'Alice');
  const tokenB = await documentToken(SERVER_2, document.id, 'owner', 'Bob');

  // A burst of five rapid edits on server-1: one client, several Yjs
  // transactions, all inside one coalescing window.
  const fragmentsA = ['A1', 'A2', 'A3', 'A4', 'A5'].map(
    (fragment) => `${fragment} via server-1;`,
  );
  const fragmentB = 'B1 via server-2;';

  const a = connect(SERVER_1, document.id, tokenA);
  const b = connect(SERVER_2, document.id, tokenB);
  try {
    await Promise.all([
      waitForSync(a.provider),
      waitForSync(b.provider),
    ]);

    a.provider.setAwarenessField('user', {name: 'Alice', color: '#2563eb'});
    b.provider.setAwarenessField('user', {name: 'Bob', color: '#7c3aed'});

    for (const fragment of fragmentsA) {
      const text = a.doc.getText(SHARED_TEXT);
      text.insert(text.length, fragment);
      await sleep(40);
    }
    await waitForText(b.doc, 'B (server-2) receiving the server-1 burst', fragmentsA);

    const bText = b.doc.getText(SHARED_TEXT);
    bText.insert(bText.length, fragmentB);
    await waitForText(a.doc, 'A (server-1) receiving the server-2 edit', [fragmentB]);
    log('cross-instance sync: ok (server-1 -> server-2 and back)');

    await waitFor(
      'A (server-1) awareness to include Bob',
      () => awarenessNames(a.provider),
      (names) => names.has('Bob'),
      PROPAGATION_TIMEOUT_MS,
    );
    await waitFor(
      'B (server-2) awareness to include Alice',
      () => awarenessNames(b.provider),
      (names) => names.has('Alice'),
      PROPAGATION_TIMEOUT_MS,
    );
    log('awareness fan-out: ok (Alice and Bob visible on both instances)');
  } finally {
    disconnect(a);
    disconnect(b);
  }

  // Both writers are gone: every room unloads and the debounced stores
  // flush, so server-3 must load the document from Postgres alone.
  await sleep(ROOM_UNLOAD_DELAY_MS);
  const tokenC = await documentToken(SERVER_3, document.id, 'owner', 'Reconnector');
  const c = connect(SERVER_3, document.id, tokenC);
  try {
    const served = await syncAndCapture(c.provider, c.doc);
    const expected = [...fragmentsA, fragmentB];
    const missing = expected.filter((fragment) => !served.includes(fragment));
    if (missing.length > 0) {
      throw new Error(
        `server-3 did not serve the persisted edits; missing ${JSON.stringify(missing)}, served ${JSON.stringify(served)}`,
      );
    }
    log('reconnect + persistence: ok (server-3 served every edit after both writers left)');
  } finally {
    disconnect(c);
  }
}

// ---------------------------------------------------------------------------
// Matrix section 2: initial peer sync (unsaved edit) + lifecycle eviction
// ---------------------------------------------------------------------------

async function proveInitialPeerSyncAndEviction() {
  const document = await createDocument(
    SERVER_1,
    `Multi-instance e2e peer-sync ${runId}`,
  );
  // All tokens are fetched up front so nothing delays the edit->connect
  // window below. The late joiner's token must be issued BEFORE the delete,
  // because the dev-token route 404s for a document that no longer exists.
  const tokenA = await documentToken(SERVER_1, document.id, 'owner', 'Peer A');
  const tokenB = await documentToken(SERVER_2, document.id, 'owner', 'Peer B');
  const tokenC = await documentToken(SERVER_3, document.id, 'owner', 'Late joiner');

  const opened = [];
  try {
    const a = connect(SERVER_1, document.id, tokenA);
    opened.push(a);
    await waitForSync(a.provider);

    // The edit server-1 will not have persisted when server-2 loads: the
    // store debounce is 1s, and B connects immediately after the insert.
    const unsavedFragment = 'unsaved-edit-via-server-1;';
    const editedAt = Date.now();
    a.doc.getText(SHARED_TEXT).insert(0, unsavedFragment);
    const b = connect(SERVER_2, document.id, tokenB);
    opened.push(b);
    const connectGapMs = Date.now() - editedAt;
    if (connectGapMs >= UNSAVED_WINDOW_MS) {
      throw new Error(
        `cannot prove the unsaved-edit path: connecting server-2 took ${connectGapMs}ms, ` +
          `outside the ${STORE_DEBOUNCE_MS}ms store-debounce window`,
      );
    }

    const served = await syncAndCapture(b.provider, b.doc);
    const servedInMs = Date.now() - editedAt;
    if (!served.includes(unsavedFragment)) {
      throw new Error(
        `server-2 served stale state to the first client: expected ${JSON.stringify(unsavedFragment)}, served ${JSON.stringify(served)}`,
      );
    }
    // The decisive anti-vacuity guard: the connect gap above only bounds
    // provider construction, while server-2's load-time DB fetch happens at
    // the WebSocket handshake. If the first sync were served after the 1s
    // store debounce could have flushed, the row may have come from
    // Postgres and the run would prove nothing — fail instead of passing
    // vacuously.
    if (servedInMs >= STORE_DEBOUNCE_MS) {
      throw new Error(
        `cannot prove the unsaved-edit path: server-2 served the first sync ${servedInMs}ms after the edit, ` +
          `outside the ${STORE_DEBOUNCE_MS}ms store-debounce window`,
      );
    }
    log(
      `initial peer sync: ok (server-2 served server-1's unpersisted edit; connect gap ${connectGapMs}ms, served in ${servedInMs}ms)`,
    );

    // --- lifecycle eviction: delete while rooms are open on 1 and 2 -------
    const roomsClosed = Promise.all([
      waitForClose(a.provider, 'room on server-1'),
      waitForClose(b.provider, 'room on server-2'),
    ]);
    // If the DELETE itself throws, the close waiters reject unawaited; mark
    // the aggregate handled so the failure stays the DELETE's, not a noise
    // unhandledRejection from the two timeouts.
    roomsClosed.catch(() => {});

    await api(SERVER_1, `/api/documents/${document.id}`, {
      method: 'DELETE',
      headers: auth(tokenA),
    });

    const [closeEventA, closeEventB] = await roomsClosed;
    for (const [instanceName, event] of [
      ['server-1', closeEventA],
      ['server-2', closeEventB],
    ]) {
      if (event?.reason !== 'Reset Connection') {
        throw new Error(
          `${instanceName} closed the room with ${JSON.stringify(event)}, expected the "Reset Connection" eviction close`,
        );
      }
    }
    log('lifecycle eviction: ok (delete on server-1 closed the live rooms on server-1 and server-2)');

    // A brand-new connection must be rejected: the document is gone from
    // the shared Postgres, so every instance fails the room lookup during
    // authentication — including server-3, which never saw the document.
    const rejected = connect(SERVER_3, document.id, tokenC);
    opened.push(rejected);
    const reason = await waitForRejection(
      rejected.provider,
      'new connection after delete',
    );
    log(`new connection rejected: ok (${JSON.stringify(reason)})`);

    // Cross-instance visibility of the delete through the API: a still-valid
    // signed document token must not make another instance serve the document.
    const deletedToken = await issuer.mint({
      actor: {id: 'After delete', name: 'After delete'},
      bucket: 'default', documentId: document.id, role: 'owner',
    });
    const readResponse = await fetchJson(`${SERVER_2.api}/api/documents/${document.id}`, {
      headers: auth(deletedToken),
    });
    if (readResponse.status !== 404) {
      throw new Error(
        `server-2 still serves the deleted document: ${readResponse.status} ${JSON.stringify(readResponse.body)}`,
      );
    }
    log('deleted everywhere: ok (server-2 document read 404)');
  } finally {
    for (const client of opened.reverse()) {
      disconnect(client);
    }
  }
}

// ---------------------------------------------------------------------------
// Matrix section 3: history coalescing + version_seq ordering
// ---------------------------------------------------------------------------

/**
 * Five rapid edits by one client on one instance. They must coalesce into
 * exactly ONE history version (Task 6), so the version count after the
 * burst is the coalescing assertion.
 */
async function burstEdits(client, prefix) {
  for (let i = 1; i <= 5; i += 1) {
    const text = client.doc.getText(SHARED_TEXT);
    text.insert(text.length, `${prefix}-${i};`);
    await sleep(40);
  }
}

async function proveHistory() {
  const document = await createDocument(
    SERVER_1,
    `Multi-instance e2e history ${runId}`,
  );
  const tokenH1 = await documentToken(SERVER_1, document.id, 'owner', 'Hx One');
  const tokenH2 = await documentToken(SERVER_2, document.id, 'owner', 'Hx Two');
  const tokenReader = await documentToken(SERVER_3, document.id, 'owner', 'Reader');
  const read = () => history(SERVER_3, document.id, tokenReader);

  const h1 = connect(SERVER_1, document.id, tokenH1);
  try {
    await waitForSync(h1.provider);
    await burstEdits(h1, 'h1');

    // Poll until the coalescing flush (1.5s after the last edit) lands.
    // Five edits MUST be one version: a count of anything other than
    // [burst, created] means coalescing broke.
    const afterBurstOne = await waitFor(
      'coalesced version for the first burst',
      read,
      (versions) =>
        versions.length === 2 && versions[0].actor.name === 'Hx One',
      HISTORY_TIMEOUT_MS,
    );
    if (afterBurstOne[1].summary !== 'Document created') {
      throw new Error(
        `unexpected initial version: ${JSON.stringify(afterBurstOne[1])}`,
      );
    }
    log('history coalescing: ok (five rapid edits on server-1 -> one version)');
  } finally {
    disconnect(h1);
  }

  // Let server-1's room unload so server-2's load is a genuine cold load.
  await sleep(ROOM_UNLOAD_DELAY_MS);

  const h2 = connect(SERVER_2, document.id, tokenH2);
  try {
    await waitForSync(h2.provider);
    await burstEdits(h2, 'h2');

    // The second burst is written by a DIFFERENT instance. The list must be
    // newest-first (version_seq DESC from Task 6): the server-2 version on
    // top, the server-1 version below it, "Document created" last.
    const versions = await waitFor(
      'coalesced version for the second burst',
      read,
      (list) =>
        list.length === 3 && list[0].actor.name === 'Hx Two',
      HISTORY_TIMEOUT_MS,
    );
    const order = versions.map((version) => version.actor.name);
    if (order.join('|') !== 'Hx Two|Hx One|Dev User') {
      throw new Error(
        `history is not newest-first by version_seq: ${JSON.stringify(versions, null, 2)}`,
      );
    }
    if (versions[2].summary !== 'Document created') {
      throw new Error(
        `unexpected initial version: ${JSON.stringify(versions[2])}`,
      );
    }
    log(
      `history ordering: ok (newest first across instances: ${order.join(' -> ')})`,
    );
  } finally {
    disconnect(h2);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  log(`# multi-instance e2e run ${runId}`);
  await startStack();
  await proveCrossInstanceSync();
  await proveInitialPeerSyncAndEviction();
  await proveHistory();
}

try {
  await main();
  log('multi-instance e2e: all checks passed');
} catch (error) {
  console.error(`\nmulti-instance e2e: FAILED — ${error instanceof Error ? error.message : error}`);
  await dumpLogs();
  process.exitCode = 1;
} finally {
  await teardown();
}
