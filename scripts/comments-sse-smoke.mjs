#!/usr/bin/env node
/**
 * Live comments SSE end-to-end acceptance smoke.
 *
 * Boots a disposable Compose project (Postgres + Redis on dynamically
 * allocated loopback ports — a foreign development stack is never touched),
 * starts the real API server from source with the production comment-event
 * wiring (mutation -> pg_notify -> dedicated LISTEN connection ->
 * per-document fan-out -> SSE), and proves the acceptance criteria with two
 * Node HTTP clients over real TCP. No browser is involved: the browser-side
 * behaviors (EventSource reconnect backoff, `useComments` refresh wiring, the
 * Go BFF path) belong to the showcase E2E suite.
 *
 * Proves, in order:
 *   * a stream denial is a JSON error, never an open stream;
 *   * a viewer (read-only) can open the stream and receive events, but
 *     POST /comments is 403, and the denied create emits no event;
 *   * a commenter receives `created`, `updated` (reply), `updated` (resolve),
 *     `deleted` in order, each within 2 seconds of the committed mutation;
 *   * the comments API still serves bodies while the raw SSE bytes never do;
 *   * a dropped client catches up through the polling fallback, and a
 *     reconnect delivers later live events within 2 seconds.
 *
 * Run with: npm run smoke:comments-sse
 */
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {unwrapCreatedDocument} from './lib/document-create.mjs';
import {allocateFreePorts} from './lib/free-ports.mjs';
import {createTokenIssuer} from './lib/token-issuer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMPOSE_FILE = path.join(ROOT, 'docker-compose.yml');
const SERVER_DIR = path.join(ROOT, 'packages/server');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const ISSUER = 'https://issuer.comments-sse.invalid';
const AUDIENCE = 'flowdoc-comments-sse';

// The acceptance budget from the plan: every live event must arrive within
// 2 seconds of the mutation that caused it.
const EVENT_DEADLINE_MS = 2_000;
// How long a stream that must stay silent is given to prove it stays silent.
const QUIET_MS = 300;

/** The identifier-only event contract; no other field may ever appear. */
const EVENT_FIELDS = new Set([
  'documentId',
  'threadId',
  'kind',
  'at',
  'annotationId',
]);

const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const THREAD_ID = `sse-smoke-thread-${RUN_ID}`;
const THREAD_ID_2 = `sse-smoke-thread-2-${RUN_ID}`;
// Distinctive markers so the "no body on the wire" audit cannot pass by
// accident: the same strings are fetched back through the comments API to
// prove the bodies really exist behind it.
const QUOTE_MARKER = `sse smoke quote ${RUN_ID}`;
const BODY_MARKER = `sse smoke body ${RUN_ID}`;
const REPLY_MARKER = `sse smoke reply ${RUN_ID}`;
const QUOTE_MARKER_2 = `sse smoke quote two ${RUN_ID}`;
const BODY_MARKER_2 = `sse smoke body two ${RUN_ID}`;

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function authHeader(token) {
  return {authorization: `Bearer ${token}`};
}

async function request(baseUrl, pathname, options = {}) {
  const headers = {...(options.token === undefined ? {} : authHeader(options.token))};
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`${baseUrl}${pathname}`, {
    headers,
    method: options.method ?? 'GET',
    signal: AbortSignal.timeout(30_000),
    ...(options.body === undefined ? {} : {body: JSON.stringify(options.body)}),
  });
  const text = await response.text();
  let body;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = undefined;
  }
  return {body, headers: response.headers, status: response.status, text};
}

function assertStatus(response, expected, label) {
  if (response.status !== expected) {
    throw new Error(
      `${label}: expected ${expected}, got ${response.status} ${response.text}`,
    );
  }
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
      } else {
        reject(
          new Error(
            `${command} ${args.join(' ')} exited with ${
              signal ? `signal ${signal}` : `code ${code}`
            }`,
          ),
        );
      }
    });
  });
}

async function waitForApi(baseUrl, server, serverLog, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (server.serverError !== undefined) {
      throw new Error(
        `API server failed to start: ${server.serverError.message}; last logs:\n${serverLog
          .slice(-40)
          .join('\n')}`,
      );
    }
    if (server.exitCode !== null) {
      throw new Error(
        `API server exited with code ${server.exitCode}; last logs:\n${serverLog
          .slice(-40)
          .join('\n')}`,
      );
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) {
        return;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for the API at ${baseUrl}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/**
 * One SSE client: a real `fetch` response consumed as a byte stream. Every
 * byte ever received is retained in `raw` for the no-body audit; frames are
 * parsed incrementally so partial TCP chunks cannot corrupt an event.
 *
 * All reads go through a single-flight slot: at most one `reader.read()` is
 * ever pending, and a racing timeout (the quiet check) must never orphan an
 * already-resolved chunk — the slot keeps it for the next consuming read.
 */
class SseClient {
  constructor(label, response, controller) {
    this.label = label;
    this.reader = response.body.getReader();
    this.controller = controller;
    this.decoder = new TextDecoder();
    this.pending = '';
    /** Every byte this client ever received, for the no-body audit. */
    this.raw = '';
    /** Events received before the caller asked for them. */
    this.eventQueue = [];
    /** The single in-flight `reader.read()`, or a resolved-but-unconsumed one. */
    this.inFlight = null;
  }

  static async open(baseUrl, pathname, token, label) {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}${pathname}`, {
      headers: token === undefined ? {} : authHeader(token),
      signal: controller.signal,
    });
    if (response.status !== 200) {
      const text = await response.text();
      controller.abort();
      throw new Error(
        `${label}: expected HTTP 200 opening ${pathname}, got ${response.status} ${text}`,
      );
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream')) {
      const text = await response.text();
      controller.abort();
      throw new Error(
        `${label}: expected text/event-stream, got ${contentType} ${text}`,
      );
    }
    if (response.body === null) {
      controller.abort();
      throw new Error(`${label}: SSE response has no body`);
    }
    const client = new SseClient(label, response, controller);
    client.contentType = contentType;
    client.cacheControl = response.headers.get('cache-control') ?? '';
    return client;
  }

  /** The shared read slot; created on demand, at most one at a time. */
  readSlot() {
    if (this.inFlight === null) {
      this.inFlight = this.reader.read().then(
        (result) => ({result}),
        (error) => {
          this.inFlight = null;
          throw error;
        },
      );
    }
    return this.inFlight;
  }

  /** Consumes one chunk from the slot, within the deadline. */
  async consumeSlot(deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(this.timeoutMessage());
    }
    const slot = this.readSlot();
    const winner = await Promise.race([
      slot,
      new Promise((resolve) => {
        setTimeout(() => resolve('timeout'), remaining);
      }),
    ]);
    if (winner === 'timeout') {
      throw new Error(this.timeoutMessage());
    }
    this.inFlight = null;
    const {result} = winner;
    if (result.done) {
      throw new Error(
        `${this.label}: SSE stream closed by the server; received so far: ${this.rawTail()}`,
      );
    }
    const text = this.decoder.decode(result.value, {stream: true});
    this.raw += text;
    this.pending += text;
  }

  timeoutMessage() {
    return `${this.label}: no SSE frame arrived within the deadline; received so far: ${this.rawTail()}`;
  }

  rawTail() {
    return JSON.stringify(this.raw.slice(-400));
  }

  async readFrame(deadline) {
    for (;;) {
      const boundary = this.pending.indexOf('\n\n');
      if (boundary !== -1) {
        const frame = this.pending.slice(0, boundary);
        this.pending = this.pending.slice(boundary + 2);
        return frame;
      }
      await this.consumeSlot(deadline);
    }
  }

  parseEvent(frame) {
    let eventName;
    let dataText;
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) {
        eventName = line.slice('event: '.length);
      } else if (line.startsWith('data: ')) {
        dataText = line.slice('data: '.length);
      } else {
        throw new Error(
          `${this.label}: unexpected SSE line ${JSON.stringify(line)} in frame ${JSON.stringify(frame)}`,
        );
      }
    }
    if (eventName !== 'comments' || dataText === undefined) {
      throw new Error(`${this.label}: malformed SSE frame: ${JSON.stringify(frame)}`);
    }
    const data = JSON.parse(dataText);
    for (const key of Object.keys(data)) {
      if (!EVENT_FIELDS.has(key)) {
        throw new Error(
          `${this.label}: SSE event carries a field beyond the identifier-only contract: ${key}`,
        );
      }
    }
    return data;
  }

  /** Waits for the next `event: comments` frame, within `timeoutMs`. */
  async nextEvent(timeoutMs = EVENT_DEADLINE_MS) {
    const queued = this.eventQueue.shift();
    if (queued !== undefined) {
      return queued;
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = await this.readFrame(deadline);
      if (frame.startsWith(':')) {
        continue; // connected / ready / heartbeat comment
      }
      return this.parseEvent(frame);
    }
  }

  /** Waits for a `: <marker>` comment frame without discarding events. */
  async waitForComment(marker, timeoutMs = EVENT_DEADLINE_MS) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const frame = await this.readFrame(deadline);
      if (frame.startsWith(':')) {
        if (frame === `: ${marker}`) {
          return;
        }
        continue;
      }
      this.eventQueue.push(this.parseEvent(frame));
    }
  }

  /**
   * Asserts that no event frame arrives within `ms`. Comment frames
   * (heartbeats) are tolerated; any `event:` frame is a violation. A chunk
   * that lands as the window closes stays cached in the read slot for the
   * next consuming read instead of being lost.
   */
  async assertQuiet(ms) {
    const deadline = Date.now() + ms;
    for (;;) {
      let boundary;
      while ((boundary = this.pending.indexOf('\n\n')) !== -1) {
        const frame = this.pending.slice(0, boundary);
        this.pending = this.pending.slice(boundary + 2);
        if (!frame.startsWith(':')) {
          throw new Error(
            `${this.label}: expected silence, received ${JSON.stringify(frame)}`,
          );
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return;
      }
      const winner = await Promise.race([
        this.readSlot(),
        new Promise((resolve) => {
          setTimeout(() => resolve('quiet'), remaining);
        }),
      ]);
      if (winner === 'quiet') {
        return;
      }
      this.inFlight = null;
      const {result} = winner;
      if (result.done) {
        throw new Error(`${this.label}: SSE stream closed by the server`);
      }
      const text = this.decoder.decode(result.value, {stream: true});
      this.raw += text;
      this.pending += text;
    }
  }

  close() {
    this.controller.abort();
  }
}

async function expectEvent(client, label, expected) {
  const started = Date.now();
  const event = await client.nextEvent();
  const elapsedMs = Date.now() - started;
  for (const [key, value] of Object.entries(expected)) {
    assert(
      event[key] === value,
      `${label}: expected ${key}=${JSON.stringify(value)}, got ${JSON.stringify(event)}`,
    );
  }
  assert(
    typeof event.at === 'string' && !Number.isNaN(Date.parse(event.at)),
    `${label}: event has no valid timestamp: ${JSON.stringify(event)}`,
  );
  console.log(`ok - ${label} (${elapsedMs}ms)`);
  return event;
}

function composeOverride({dbPort, redisPort}) {
  return `services:
  db-e2e:
    ports: !override
      - "127.0.0.1:${dbPort}:5432"
  redis:
    ports: !override
      - "127.0.0.1:${redisPort}:6379"
`;
}

async function main() {
  const workDir = mkdtempSync(path.join(tmpdir(), 'flowdoc-comments-sse-'));
  const overrideFile = path.join(workDir, 'compose.override.yml');
  const project = `flowdoc-comments-sse-${process.pid}-${Date.now()}`;
  const [dbPort, redisPort, apiPort, collabPort, wsHealthPort] =
    await allocateFreePorts(5);
  writeFileSync(overrideFile, composeOverride({dbPort, redisPort}));

  const compose = [
    'compose',
    '-p',
    project,
    '--profile',
    'e2e',
    '-f',
    COMPOSE_FILE,
    '-f',
    overrideFile,
  ];
  const auth = await createTokenIssuer({
    audience: AUDIENCE,
    issuer: ISSUER,
    ttlSeconds: 600,
  });
  let server;
  let shuttingDown = false;
  const serverLog = [];
  const clients = [];

  // A foreign shell environment must not leak another stack's auth into the
  // child; the removed dev-auth names are refused outright by env.ts.
  const childEnv = {...process.env};
  delete childEnv.AUTH_MODE;
  delete childEnv.ALLOW_UNSAFE_PUBLIC_DEV_AUTH;
  delete childEnv.AUTH_SERVICE_TOKEN;
  delete childEnv.AUTH_JWKS_URL;
  delete childEnv.AUTH_PUBLIC_KEY_FILE;

  const stopServer = async () => {
    if (server === undefined || server.exitCode !== null) {
      return;
    }
    server.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        server.kill('SIGKILL');
        resolve();
      }, 8_000);
      server.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  const teardown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    for (const client of clients) {
      client.close();
    }
    await stopServer();
    try {
      await run('docker', [...compose, 'down', '-v', '--remove-orphans'], {
        stdio: 'ignore',
      });
    } catch {
      // Best effort: teardown must not mask the test result.
    }
    auth.cleanup();
    rmSync(workDir, {force: true, recursive: true});
  };

  const onSignal = (code) => {
    void teardown().finally(() => process.exit(code));
  };
  process.once('SIGINT', () => onSignal(130));
  process.once('SIGTERM', () => onSignal(143));

  try {
    await run('docker', [...compose, 'up', '-d', '--wait', 'db-e2e', 'redis']);

    // The real server, from source, with the production comment-event
    // wiring: mutations pg_notify on commit, a dedicated LISTEN connection
    // fans out per document, and the SSE route serves the subscribers.
    server = spawn(TSX, ['src/index.ts'], {
      cwd: SERVER_DIR,
      env: {
        ...childEnv,
        API_BIND_HOST: '127.0.0.1',
        API_DOCS_ENABLED: 'false',
        API_PORT: String(apiPort),
        AUTH_AUDIENCE: AUDIENCE,
        AUTH_ISSUER: ISSUER,
        AUTH_PUBLIC_KEY_FILE: auth.publicKeyFile,
        AUTO_MIGRATE: 'true',
        COLLAB_BIND_HOST: '127.0.0.1',
        COLLAB_PORT: String(collabPort),
        CORS_ORIGIN: `http://127.0.0.1:${apiPort}`,
        DATABASE_URL: `postgres://lexical:lexical@127.0.0.1:${dbPort}/lexical`,
        DRAIN_DELAY_MS: '100',
        ENCRYPTION_DEV_KEY: randomBytes(32).toString('base64'),
        ENCRYPTION_PROVIDER: 'local',
        NODE_ENV: 'development',
        REDIS_URL: `redis://127.0.0.1:${redisPort}`,
        SHUTDOWN_TIMEOUT_MS: '5000',
        STORAGE_PROVIDER: 'local',
        WS_HEALTH_PORT: String(wsHealthPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.once('error', (error) => {
      server.serverError = error;
    });
    const log = (chunk) => {
      for (const line of chunk.toString().split(/\r?\n/)) {
        if (line === '') continue;
        console.log(`[sse-server] ${line}`);
        serverLog.push(line);
        if (serverLog.length > 200) serverLog.shift();
      }
    };
    server.stdout.on('data', log);
    server.stderr.on('data', log);

    const baseUrl = `http://127.0.0.1:${apiPort}`;
    await waitForApi(baseUrl, server, serverLog);

    // Setup: one document, three roles. The owner creates the document; the
    // viewer and commenter hold document-scoped tokens for it.
    const ownerToken = await auth.mint({
      actor: {id: 'sse-owner', name: 'SSE Owner'},
      bucket: 'default',
      role: 'owner',
    });
    const created = await request(baseUrl, '/api/buckets/default/documents', {
      body: {title: 'Comments SSE smoke'},
      method: 'POST',
      token: ownerToken,
    });
    assertStatus(created, 201, 'POST document');
    const documentId = unwrapCreatedDocument(created.body).id;
    const viewerToken = await auth.mint({
      actor: {id: 'sse-viewer', name: 'SSE Viewer'},
      bucket: 'default',
      documentId,
      role: 'viewer',
    });
    const commenterToken = await auth.mint({
      actor: {id: 'sse-commenter', name: 'SSE Commenter'},
      bucket: 'default',
      documentId,
      role: 'commenter',
    });
    const eventsPath = `/api/documents/${documentId}/comments/events`;
    const commentsPath = `/api/documents/${documentId}/comments`;

    // A stream denial must be a JSON error, never an open stream.
    const denied = await fetch(`${baseUrl}${eventsPath}`, {
      signal: AbortSignal.timeout(30_000),
    });
    const deniedText = await denied.text();
    assert(
      denied.status === 401,
      `unauthenticated stream open: expected 401, got ${denied.status} ${deniedText}`,
    );
    assert(
      !(denied.headers.get('content-type') ?? '').includes('text/event-stream'),
      `a stream denial must be a JSON error, not an open SSE response`,
    );
    console.log('ok - unauthenticated stream request is a JSON 401, not an open stream');

    // Client 1: the viewer opens the stream (read capability is sufficient).
    const viewer = await SseClient.open(
      baseUrl,
      eventsPath,
      viewerToken,
      'viewer',
    );
    clients.push(viewer);
    await viewer.waitForComment('connected');
    await viewer.waitForComment('ready');
    assert(
      viewer.cacheControl === 'no-cache, no-transform',
      `viewer: unexpected cache-control ${viewer.cacheControl}`,
    );
    console.log('ok - viewer opened the stream with a read-only token');

    // Client 2: the commenter opens the same document's stream.
    const commenter = await SseClient.open(
      baseUrl,
      eventsPath,
      commenterToken,
      'commenter',
    );
    clients.push(commenter);
    await commenter.waitForComment('connected');
    await commenter.waitForComment('ready');
    console.log('ok - commenter opened the stream');

    // The viewer can read comments but must not create one.
    const viewerRead = await request(baseUrl, commentsPath, {token: viewerToken});
    assertStatus(viewerRead, 200, 'GET comments as viewer');
    assert(
      Array.isArray(viewerRead.body?.threads),
      'viewer thread list shape',
    );
    const viewerPost = await request(baseUrl, commentsPath, {
      body: {body: BODY_MARKER, quote: QUOTE_MARKER},
      method: 'POST',
      token: viewerToken,
    });
    assertStatus(viewerPost, 403, 'POST comment as viewer');
    console.log('ok - viewer reads comments but POST /comments is 403');

    // A failed mutation must not emit an event on any stream.
    await viewer.assertQuiet(QUIET_MS);
    await commenter.assertQuiet(QUIET_MS);
    console.log('ok - the denied create emitted no event');

    // created: the commenter creates the thread both clients follow.
    const createdThread = await request(baseUrl, commentsPath, {
      body: {id: THREAD_ID, body: BODY_MARKER, quote: QUOTE_MARKER},
      method: 'POST',
      token: commenterToken,
    });
    assertStatus(createdThread, 201, 'POST comment as commenter');
    assert(
      createdThread.body?.thread?.id === THREAD_ID,
      'created thread id echoed',
    );
    await expectEvent(viewer, 'viewer sees created', {
      documentId,
      kind: 'created',
      threadId: THREAD_ID,
    });
    await expectEvent(commenter, 'commenter sees created', {
      documentId,
      kind: 'created',
      threadId: THREAD_ID,
    });

    // updated: a reply bumps its thread.
    const reply = await request(
      baseUrl,
      `${commentsPath}/${THREAD_ID}/replies`,
      {
        body: {body: REPLY_MARKER},
        method: 'POST',
        token: commenterToken,
      },
    );
    assertStatus(reply, 201, 'POST reply as commenter');
    await expectEvent(viewer, 'viewer sees the reply as updated', {
      documentId,
      kind: 'updated',
      threadId: THREAD_ID,
    });
    await expectEvent(commenter, 'commenter sees the reply as updated', {
      documentId,
      kind: 'updated',
      threadId: THREAD_ID,
    });

    // updated: resolving is still an update to the same thread.
    const resolved = await request(baseUrl, `${commentsPath}/${THREAD_ID}`, {
      body: {resolved: true},
      method: 'PATCH',
      token: commenterToken,
    });
    assertStatus(resolved, 200, 'PATCH resolve as commenter');
    assert(
      resolved.body?.thread?.resolved === true,
      'resolve response carries resolved=true',
    );
    await expectEvent(viewer, 'viewer sees the resolve as updated', {
      documentId,
      kind: 'updated',
      threadId: THREAD_ID,
    });
    await expectEvent(commenter, 'commenter sees the resolve as updated', {
      documentId,
      kind: 'updated',
      threadId: THREAD_ID,
    });

    // Positive control: the polling surface (the exact API the React hook
    // falls back to) serves the bodies the stream must never carry.
    const polled = await request(baseUrl, commentsPath, {token: viewerToken});
    assertStatus(polled, 200, 'GET comments poll');
    const polledThread = polled.body?.threads?.find(
      (thread) => thread.id === THREAD_ID,
    );
    assert(polledThread !== undefined, 'poll: thread missing');
    assert(polledThread.body === BODY_MARKER, 'poll: thread body missing');
    assert(polledThread.quote === QUOTE_MARKER, 'poll: thread quote missing');
    assert(polledThread.resolved === true, 'poll: resolved flag missing');
    const replies = await request(
      baseUrl,
      `${commentsPath}/${THREAD_ID}/replies`,
      {token: viewerToken},
    );
    assertStatus(replies, 200, 'GET replies as viewer');
    assert(
      replies.body?.replies?.some((entry) => entry.body === REPLY_MARKER),
      'poll: reply body missing',
    );
    console.log('ok - polling fallback serves the bodies the stream omits');

    // Reconnect and polling fallback: drop the viewer mid-stream. The delete
    // below must NOT be replayed to it — the stream is a wake-up signal, not
    // a log — so the dropped client catches up by polling instead.
    viewer.close();
    const deleted = await request(baseUrl, `${commentsPath}/${THREAD_ID}`, {
      method: 'DELETE',
      token: commenterToken,
    });
    assertStatus(deleted, 204, 'DELETE thread as commenter');
    await expectEvent(commenter, 'commenter sees deleted in order', {
      documentId,
      kind: 'deleted',
      threadId: THREAD_ID,
    });
    const afterDelete = await request(baseUrl, commentsPath, {
      token: viewerToken,
    });
    assertStatus(afterDelete, 200, 'GET comments after the missed delete');
    assert(
      !afterDelete.body?.threads?.some((thread) => thread.id === THREAD_ID),
      'polling fallback: the deleted thread is still listed',
    );
    console.log('ok - the dropped client caught up through the polling fallback');

    // A fresh connection must deliver later live events within 2 seconds.
    const reconnected = await SseClient.open(
      baseUrl,
      eventsPath,
      viewerToken,
      'viewer-reconnect',
    );
    clients.push(reconnected);
    await reconnected.waitForComment('ready');
    const second = await request(baseUrl, commentsPath, {
      body: {id: THREAD_ID_2, body: BODY_MARKER_2, quote: QUOTE_MARKER_2},
      method: 'POST',
      token: commenterToken,
    });
    assertStatus(second, 201, 'POST second thread as commenter');
    await expectEvent(reconnected, 'reconnected viewer sees the later created', {
      documentId,
      kind: 'created',
      threadId: THREAD_ID_2,
    });
    await expectEvent(commenter, 'commenter sees the later created', {
      documentId,
      kind: 'created',
      threadId: THREAD_ID_2,
    });
    console.log('ok - reconnect delivers later live events');

    // The audit: across every byte of every stream, no body, quote, author,
    // or marker string may appear — identifiers only.
    const allRaw = clients.map((client) => client.raw).join('\n');
    for (const forbidden of [
      QUOTE_MARKER,
      BODY_MARKER,
      REPLY_MARKER,
      QUOTE_MARKER_2,
      BODY_MARKER_2,
      '"body"',
      '"quote"',
      '"author"',
    ]) {
      assert(
        !allRaw.includes(forbidden),
        `raw SSE bytes contain ${JSON.stringify(forbidden)}`,
      );
    }
    console.log('ok - raw SSE bytes carry identifiers only, never bodies');

    console.log('comments SSE smoke: all checks passed');
  } finally {
    await teardown();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exitCode = 1;
  }
}
