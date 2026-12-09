#!/usr/bin/env node
/**
 * Shared-socket spike for the document-tree editor.
 *
 * The Phase 1 editor must host every visible section provider on one
 * Hocuspocus WebSocket per tab. This harness proves the provider layer already
 * supports that:
 *
 *   - one `HocuspocusProviderWebsocket`;
 *   - two `HocuspocusProvider`s with different document names attached to it;
 *   - `globalThis.WebSocket` wrapped with a counter, so the assertion is about
 *     real sockets, not provider objects;
 *   - an edit in document A does not appear in document B;
 *   - both providers sync again after a reconnect, still on one new socket.
 *
 * The FlowDoc `CollaborativeEditor` wrapper still creates a provider per
 * editor; wiring the shared socket through that wrapper is the Phase 1 change
 * documented on the spike page.
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import process from 'node:process';

import {createTokenIssuer} from './lib/token-issuer.mjs';
import {ownerToken, writeAuthOverride} from './lib/harness-auth.mjs';

import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
} from '@hocuspocus/provider';
import * as Y from 'yjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const COMPOSE_PROJECT = 'flowdoc-tree-socket-e2e';
const COMPOSE_FILE = 'docker-compose.multi.yml';
const AUTH_OVERRIDE = path.join(ROOT, '.superpowers', `tree-socket-auth-${process.pid}.yml`);
const COMPOSE = ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, '-f', AUTH_OVERRIDE];

const issuer = await createTokenIssuer({audience: 'flowdoc-tree-socket'});
const setupToken = await ownerToken(issuer);
const SERVER_1 = {
  name: 'server-1',
  api: 'http://127.0.0.1:3001',
  ws: 'ws://127.0.0.1:1234',
};
const SHARED_TEXT = 'shared-socket-spike';
const READY_TIMEOUT_MS = 30_000;
const SYNC_TIMEOUT_MS = 20_000;
const STORE_DEBOUNCE_MS = 1_500;

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
let shuttingDown = false;

function log(line) {
  console.log(line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function compose(args, options = {}) {
  return run('docker', [...COMPOSE, ...args], options);
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  if (text !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return {status: response.status, ok: response.ok, body};
}

async function api(instance, pathname, options = {}) {
  const response = await fetchJson(`${instance.api}${pathname}`, options);
  if (!response.ok) {
    throw new Error(
      `${options.method ?? 'GET'} ${instance.name}${pathname} -> ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function waitFor(label, read, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) {
      return last;
    }
    await sleep(50);
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms; last: ${JSON.stringify(last)}`);
}

async function startStack() {
  log(`# shared-socket spike ${runId}`);
  writeAuthOverride(AUTH_OVERRIDE, issuer);
  try {
    await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // A previous crashed run may hold the ports.
  }
  await compose(['up', '-d', '--build', '--wait', '--wait-timeout', '300']);
  await waitFor(
    'server-1 readiness',
    () => fetchJson(`${SERVER_1.api}/api/ready`),
    ({ok, body}) => ok && body?.ready === true,
    READY_TIMEOUT_MS,
  );
  log('# server-1: ready');
}

async function dumpLogs() {
  try {
    await compose(['logs', '--no-color', '--timestamps', '--tail', '200']);
  } catch {
    // Best effort.
  }
}

async function teardown() {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  try {
    await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // Best effort.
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

async function createDocument(title) {
  const created = await api(SERVER_1, '/api/documents', {
    method: 'POST',
    headers: {authorization: `Bearer ${setupToken}`, 'content-type': 'application/json'},
    body: JSON.stringify({title}),
  });
  const document = created?.document;
  if (typeof document?.id !== 'string') {
    throw new Error(`Create returned no id: ${JSON.stringify(document)}`);
  }
  return document;
}

async function documentToken(documentId, name) {
  return issuer.mint({
    actor: {id: name, name},
    bucket: 'default', documentId, role: 'owner',
  });
}

function waitForSync(provider, timeoutMs = SYNC_TIMEOUT_MS) {
  if (provider.synced) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.off('synced', onSynced);
      reject(new Error(`Timed out waiting for ${provider.configuration.name} to sync`));
    }, timeoutMs);
    const onSynced = ({state}) => {
      if (!state) {
        return;
      }
      clearTimeout(timer);
      provider.off('synced', onSynced);
      resolve();
    };
    provider.on('synced', onSynced);
  });
}

function waitForReconnect(provider, timeoutMs = SYNC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      provider.off('synced', onSynced);
      reject(
        new Error(
          `Timed out waiting for ${provider.configuration.name} to resync after reconnect`,
        ),
      );
    }, timeoutMs);
    const onSynced = ({state}) => {
      if (!state) {
        return;
      }
      clearTimeout(timer);
      provider.off('synced', onSynced);
      resolve();
    };
    provider.on('synced', onSynced);
  });
}

async function main() {
  await startStack();

  const documentA = await createDocument(`Shared socket A ${runId}`);
  const documentB = await createDocument(`Shared socket B ${runId}`);
  const tokenA = await documentToken(documentA.id, 'Socket A');
  const tokenB = await documentToken(documentB.id, 'Socket B');

  // Count real sockets, not provider objects. Hocuspocus reads the global
  // WebSocket when it creates a connection, so this wrapper sees every one.
  const RealWebSocket = globalThis.WebSocket;
  let socketCount = 0;
  class CountingWebSocket extends RealWebSocket {
    constructor(...args) {
      super(...args);
      socketCount += 1;
    }
  }
  globalThis.WebSocket = CountingWebSocket;

  const docA = new Y.Doc();
  const docB = new Y.Doc();
  // Attach every provider first, then open the one socket: a pre-connected
  // socket calls provider.onOpen() from attach() before `_isAttached` is set,
  // which drops the first auth message.
  const websocket = new HocuspocusProviderWebsocket({
    autoConnect: false,
    url: SERVER_1.ws,
  });
  const providerA = new HocuspocusProvider({
    document: docA,
    name: documentA.id,
    token: tokenA,
    websocketProvider: websocket,
  });
  const providerB = new HocuspocusProvider({
    document: docB,
    name: documentB.id,
    token: tokenB,
    websocketProvider: websocket,
  });

  // A provider given a shared websocketProvider does not manage the socket,
  // so Hocuspocus 4.9 does not attach it in the constructor. Attach both
  // explicitly before opening the one socket.
  providerA.attach();
  providerB.attach();

  try {
    void websocket.connect();
    await Promise.all([waitForSync(providerA), waitForSync(providerB)]);
    if (socketCount !== 1) {
      throw new Error(
        `expected one shared WebSocket for both providers, saw ${socketCount}`,
      );
    }
    log(`shared socket: ok (one WebSocket for two providers, count=${socketCount})`);

    docA.getText(SHARED_TEXT).insert(0, 'A-only');
    await sleep(500);
    const textA = docA.getText(SHARED_TEXT).toString();
    const textB = docB.getText(SHARED_TEXT).toString();
    if (textA !== 'A-only') {
      throw new Error(`document A edit was lost: ${JSON.stringify(textA)}`);
    }
    if (textB !== '') {
      throw new Error(
        `document B received document A's edit: ${JSON.stringify(textB)}`,
      );
    }
    log('document isolation: ok (A edited, B unchanged)');

    // Let the server persist A before reconnecting.
    await sleep(STORE_DEBOUNCE_MS);

    const syncedA = waitForReconnect(providerA);
    const syncedB = waitForReconnect(providerB);
    const socketsBefore = socketCount;
    websocket.disconnect();
    await sleep(200);
    await websocket.connect();
    await Promise.all([syncedA, syncedB]);

    const socketsAfter = socketCount;
    if (socketsAfter !== socketsBefore + 1) {
      throw new Error(
        `reconnect should open exactly one new shared socket, saw ${socketsAfter - socketsBefore}`,
      );
    }
    if (docA.getText(SHARED_TEXT).toString() !== 'A-only') {
      throw new Error('document A lost its text across reconnect');
    }
    if (docB.getText(SHARED_TEXT).toString() !== '') {
      throw new Error('document B gained text across reconnect');
    }
    log(
      `reconnect: ok (both providers resynced on one new WebSocket, count=${socketsAfter})`,
    );
  } finally {
    providerA.destroy();
    providerB.destroy();
    websocket.destroy();
    docA.destroy();
    docB.destroy();
    globalThis.WebSocket = RealWebSocket;
  }
}

try {
  await main();
  log('shared-socket spike: all checks passed');
} catch (error) {
  console.error(
    `\nshared-socket spike: FAILED — ${
      error instanceof Error ? error.stack : error
    }`,
  );
  await dumpLogs();
  process.exitCode = 1;
} finally {
  await teardown();
}
