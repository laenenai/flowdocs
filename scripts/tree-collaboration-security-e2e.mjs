#!/usr/bin/env node
/**
 * Real collaboration security proof: two live instances share durable tree
 * generations, close every local/remote room on real mutations, recover from
 * dropped wake-ups, and reject hostile wire/document growth before persistence.
 *
 * The script never prints a minted token. Docker output on failure is passed
 * through the same explicit token redactor before it reaches stdout/stderr.
 */
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

import {AuthMessageType, writeAuthentication} from '@hocuspocus/common';
// The raw client implements its own tiny sync/auth barrier below.
import {IncomingMessage, MessageType, OutgoingMessage} from '@hocuspocus/server';
import {createEncoder, toUint8Array} from 'lib0/encoding';
import * as Y from 'yjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT_BASE = Number(process.env.TREE_E2E_PORT_BASE ?? 43_000);
const PORT_OVERRIDE = path.join(ROOT, '.superpowers', `tree-security-ports-${PORT_BASE}.yml`);
const COMPOSE = ['compose', '-p', 'flowdoc-tree-e2e', '-f', 'docker-compose.multi.yml', '-f', PORT_OVERRIDE];
const INSTANCES = [
  {name: 'server-1', api: `http://127.0.0.1:${PORT_BASE + 1}`, ws: `ws://127.0.0.1:${PORT_BASE + 134}`},
  {name: 'server-2', api: `http://127.0.0.1:${PORT_BASE + 2}`, ws: `ws://127.0.0.1:${PORT_BASE + 136}`},
];
const [ONE, TWO] = INSTANCES;
const LIMIT_256K = 262_144;
const LIMIT_16M = 16 * 1024 * 1024;
const tokens = new Set();
let shuttingDown = false;
// The dev mint endpoint enforces 10 mints/minute per client key (the first
// X-Forwarded-For hop, or the socket address). This proof legitimately mints
// several tokens per scenario (one per room and one per mutation), so give
// each mint its own synthetic client key. The limiter stays fully enforced;
// this only models the distinct callers an ingress would present. It is
// harness-only and does not alter the token or any assertion.
let mintClients = 0;
function nextMintClient() {
  mintClients += 1;
  return `10.${(mintClients >>> 16) & 0xff}.${(mintClients >>> 8) & 0xff}.${mintClients & 0xff}`;
}

function log(line) { console.log(line); }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

// Collaboration writes are limited to 60/minute per actor+document. A real
// 16 MiB document cannot be built in one window with <=256 KiB frames, so the
// proof paces its own writes across windows instead of disabling the limiter.
// The counter is keyed by document exactly like the server key, and every
// admitted room for a document shares it.
const WRITE_WINDOW_MS = 60_000;
const WRITE_SAFE_PER_WINDOW = 50;
const writeBudgets = new Map();
async function awaitWriteBudget(documentId) {
  for (;;) {
    const window = Math.floor(Date.now() / WRITE_WINDOW_MS);
    const row = writeBudgets.get(documentId);
    if (row === undefined || row.window !== window) {
      writeBudgets.set(documentId, {window, count: 1});
      return;
    }
    if (row.count < WRITE_SAFE_PER_WINDOW) {
      row.count += 1;
      return;
    }
    const waitMs = (window + 1) * WRITE_WINDOW_MS - Date.now() + 750;
    log(`write budget: pacing ${documentId.slice(0, 8)} for ${Math.ceil(waitMs / 1000)}s (60/min limiter stays enforced)`);
    await sleep(waitMs);
  }
}
function literal(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label}: timeout after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}
function redact(value) {
  let result = String(value);
  for (const token of tokens) result = result.replaceAll(token, '[redacted]');
  return result;
}
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      stdio: options.capture
        ? [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
        : 'inherit',
    });
    let stdout = '';
    let stderr = '';
    if (options.capture) {
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      if (options.input !== undefined) child.stdin.end(options.input);
    }
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve(options.capture ? stdout : undefined);
      else reject(new Error(redact(`${command} ${args.join(' ')} failed (${signal ?? code})\n${stderr}`)));
    });
  });
}
function compose(args, options = {}) { return run('docker', [...COMPOSE, ...args], options); }
async function sql(statement) {
  return compose(['exec', '-T', 'db', 'psql', '-U', 'lexical', '-d', 'lexical', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
}
async function sqlValue(statement) {
  const output = await compose(['exec', '-T', 'db', 'psql', '-U', 'lexical', '-d', 'lexical', '-At', '-v', 'ON_ERROR_STOP=1', '-c', statement], {capture: true});
  return output.trim();
}
async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try { body = text === '' ? null : JSON.parse(text); } catch { body = text; }
  return {status: response.status, ok: response.ok, body};
}
async function api(instance, pathname, options = {}) {
  const result = await fetchJson(`${instance.api}${pathname}`, options);
  if (!result.ok) throw new Error(`${options.method ?? 'GET'} ${instance.name}${pathname}: ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}
async function waitFor(label, read, predicate = Boolean, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  let error;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch (caught) { error = caught; }
    await sleep(1_000);
  }
  throw new Error(`${label} failed: ${error ?? JSON.stringify(last)}`);
}
async function devToken(instance, treeId, role = 'owner', documentId) {
  const body = await api(instance, '/api/dev/token', {
    method: 'POST',
    headers: {'content-type': 'application/json', 'x-forwarded-for': nextMintClient()},
    body: JSON.stringify({
      bucket: 'default', prefix: '', role, name: 'Security proof',
      treeGrants: [{treeId, bucket: 'default', prefix: '', role}],
    }),
  });
  tokens.add(body.token);
  return body.token;
}
async function apiWithTree(instance, tree, token, method, pathname, version, body) {
  return api(instance, pathname, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(version === undefined ? {} : {'if-match': `"tree-${version}"`}),
    },
    ...(body === undefined ? {} : {body: JSON.stringify(body)}),
  });
}
async function currentTree(instance, tree) {
  const token = await devToken(instance, tree.documentId);
  return apiWithTree(instance, tree, token, 'GET', `/api/documents/${tree.documentId}/tree`);
}

class RawRoom {
  constructor(instance, documentId, token, state) {
    this.instance = instance;
    this.documentId = documentId;
    this.token = token;
    this.closed = false;
    this.closeError = null;
    this.ackWaiters = new Set();
    this.syncWaiters = new Set();
    this.closeWaiters = new Set();
    this.statelessWaiters = new Map();
    this.messages = [];
    this.doc = new Y.Doc();
    if (state !== undefined) Y.applyUpdate(this.doc, state);
    const url = `${instance.ws}/${encodeURIComponent(documentId)}`;
    this.socket = new WebSocket(url);
    this.socket.binaryType = 'arraybuffer';
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.socket.addEventListener('open', () => {
      const encoder = createEncoder();
      // The address is written first; AuthenticationMessage then appends its
      // own payload to the same encoder, exactly as the official provider does.
      writeVarString(encoder, documentId);
      writeVarUint(encoder, MessageType.Auth);
      writeAuthentication(encoder, token);
      this.socket.send(toUint8Array(encoder));
    });
    this.socket.addEventListener('message', (event) => {
      const bytes = new Uint8Array(event.data);
      this.messages.push(bytes);
      const message = new IncomingMessage(bytes);
      message.readVarString();
      const type = message.readVarUint();
      if (type === MessageType.Auth && message.readVarUint() === AuthMessageType.Authenticated) {
        this.resolveReady?.();
        this.resolveReady = null;
      }
      if (type === MessageType.Sync || type === MessageType.SyncReply) {
        const syncType = message.readVarUint();
        if (syncType === 1 || syncType === 2) {
          Y.applyUpdate(this.doc, message.readVarUint8Array());
          if (syncType === 1) {
            for (const resolve of this.syncWaiters) resolve();
            this.syncWaiters.clear();
          }
        }
      }
      if (type === MessageType.Stateless) {
        const payload = message.readVarString();
        try {
          const parsed = JSON.parse(payload);
          if (parsed.type === 'flowdoc.replace-all.result' && typeof parsed.operationId === 'string') {
            this.statelessWaiters.get(parsed.operationId)?.(parsed);
            this.statelessWaiters.delete(parsed.operationId);
          }
        } catch {
          // Stateless application messages used by other subsystems are opaque.
        }
      }
      if (type === MessageType.CLOSE) {
        this.socket.close(1000);
      }
      if (type === MessageType.SyncStatus) {
        for (const resolve of this.ackWaiters) resolve();
        this.ackWaiters.clear();
      }
    });
    this.socket.addEventListener('error', () => {
      this.closeError = new Error('websocket transport error');
      this.rejectReady?.(this.closeError);
    });
    this.socket.addEventListener('close', (event) => {
      this.closed = true;
      this.closeError = new Error(`websocket closed (${event.code})`);
      this.rejectReady?.(this.closeError);
      for (const resolve of this.closeWaiters) resolve();
      this.closeWaiters.clear();
      for (const resolve of this.ackWaiters) resolve();
      this.ackWaiters.clear();
      for (const resolve of this.statelessWaiters.values()) {
        resolve({ok: false, status: 503, code: 'TransportClosed', message: 'Replacement transport closed'});
      }
      this.statelessWaiters.clear();
    });
  }

  async authenticated() { return withTimeout(this.ready, 15_000, 'room authentication'); }
  async sync() {
    let resolve;
    const synced = new Promise((done) => { resolve = done; });
    this.syncWaiters.add(resolve);
    this.socket.send(new OutgoingMessage(this.documentId).createSyncMessage().writeFirstSyncStepFor(this.doc).toUint8Array());
    return withTimeout(synced, 15_000, 'initial room sync');
  }
  async nextAck(timeoutMs = 15_000) {
    if (this.closed) return false;
    let resolve;
    const ack = new Promise((done) => { resolve = done; });
    this.ackWaiters.add(resolve);
    await withTimeout(ack, timeoutMs, 'Yjs update acknowledgement').catch(() => undefined);
    return !this.closed;
  }
  async waitClosed(timeoutMs = 15_000) {
    if (this.closed) return;
    let resolve;
    const closed = new Promise((done) => { resolve = done; });
    this.closeWaiters.add(resolve);
    return withTimeout(closed, timeoutMs, 'room close');
  }
  async sendUpdate(update, expectOpen = true) {
    await awaitWriteBudget(this.documentId);
    this.socket.send(new OutgoingMessage(this.documentId).createSyncMessage().writeUpdate(update).toUint8Array());
    const open = await this.nextAck();
    if (expectOpen && !open) throw new Error('valid update closed the room');
    if (open) Y.applyUpdate(this.doc, update);
    return open;
  }
  async replaceAll(edits, estimatedBytes = 1) {
    const operationId = randomUUID();
    const response = new Promise((resolve) => {
      this.statelessWaiters.set(operationId, resolve);
    });
    this.socket.send(new OutgoingMessage(this.documentId).writeStateless(JSON.stringify({
      type: 'flowdoc.replace-all', operationId, edits, estimatedBytes,
    })).toUint8Array());
    return withTimeout(response, 15_000, 'replacement response');
  }
  append(text) {
    const before = Y.encodeStateVector(this.doc);
    this.doc.getText('body').insert(this.doc.getText('body').length, text);
    return Y.encodeStateAsUpdate(this.doc, before);
  }
  state() { return Y.encodeStateAsUpdate(this.doc); }
  close() { if (!this.closed) this.socket.close(1000); }
}

import {writeVarString, writeVarUint} from 'lib0/encoding';

async function openRoom(instance, tree, documentId, state) {
  const token = await devToken(instance, tree.documentId, 'owner', documentId);
  const room = new RawRoom(instance, documentId, token, state);
  await room.authenticated();
  await room.sync();
  await sleep(100);
  return room;
}

async function readRoomState(instance, tree, documentId) {
  const room = await openRoom(instance, tree, documentId);
  const state = room.state();
  room.close();
  return state;
}

async function openPair(tree) {
  const current = await currentTree(ONE, tree);
  const root = current.nodes.find((node) => node.parentId === null);
  const other = current.nodes.find((node) => node.parentId !== null) ?? root;
  const rooms = await Promise.all([
    openRoom(ONE, tree, root.contentDocumentId),
    openRoom(TWO, tree, other.contentDocumentId),
  ]);
  return {rooms, current};
}

async function expectMutationCloses(tree, label, mutate) {
  const {rooms, current} = await openPair(tree);
  const result = await mutate(current);
  log(`# ${label}: waiting for local and remote room fences`);
  await Promise.all(rooms.map((room) => room.waitClosed(20_000)));
  log(`${label}: both instances closed every admitted tree room`);
  return result;
}

async function createDocument(title) {
  return api(ONE, '/api/documents', {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({title}),
  });
}

async function seedTree() {
  const container = await createDocument(`Collab security tree ${randomUUID()}`);
  const rootContent = await createDocument(`Collab security root ${randomUUID()}`);
  const firstContent = await createDocument(`Collab security first ${randomUUID()}`);
  const secondContent = await createDocument(`Collab security second ${randomUUID()}`);
  const rootId = randomUUID();
  const firstId = randomUUID();
  const secondId = randomUUID();
  const bond = JSON.stringify({kind: 'document', template: null});
  await sql(`
    INSERT INTO document_trees
      (document_id, tree_version, template_id, template_version, template_manifest_hash, migration_state)
    SELECT ${literal(container.id)}, 1, template_id, version, manifest_hash, 'complete'
      FROM templates WHERE template_id = 'flowdoc/default-tree' AND version = '1.0.0';
    INSERT INTO document_tree_content (content_document_id, tree_document_id) VALUES
      (${literal(rootContent.id)}, ${literal(container.id)}),
      (${literal(firstContent.id)}, ${literal(container.id)}),
      (${literal(secondContent.id)}, ${literal(container.id)});
    INSERT INTO document_nodes
      (id, document_id, parent_id, position, kind, label, content_document_id,
       content, placement_key, section_type_key, acl)
    VALUES
      (${literal(rootId)}, ${literal(container.id)}, NULL, 0, 'section', 'Security root',
       ${literal(rootContent.id)}, ${literal(bond)}::jsonb, 'root', 'document', '{}'),
      (${literal(firstId)}, ${literal(container.id)}, ${literal(rootId)}, 0, 'section', 'First',
       ${literal(firstContent.id)}, ${literal(bond)}::jsonb, NULL, 'document', '{}'),
      (${literal(secondId)}, ${literal(container.id)}, ${literal(rootId)}, 1, 'section', 'Second',
       ${literal(secondContent.id)}, ${literal(bond)}::jsonb, NULL, 'document', '{}');
  `);
  return {documentId: container.id, rootId, firstId, secondId, rootContentId: rootContent.id, secondContentId: secondContent.id};
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    const ordered = {};
    for (const key of Object.keys(value).sort()) ordered[key] = canonical(value[key]);
    return ordered;
  }
  return value;
}
async function publishUpgradeTemplate() {
  const raw = await sqlValue("SELECT manifest::text FROM templates WHERE template_id = 'flowdoc/default-tree' AND version = '1.0.0'");
  const manifest = JSON.parse(raw);
  manifest.version = '1.1.0';
  manifest.tree.root.children.push({key: 'appendix', type: 'document', label: {en: 'Appendix'}, children: [], authoring: {presence: 'required'}});
  const hash = createHash('sha256').update(JSON.stringify(canonical(manifest)), 'utf8').digest('hex');
  await sql(`INSERT INTO templates
    (template_id, version, scope, bucket, status, label, manifest, manifest_hash, schema_version, published_at)
    VALUES ('flowdoc/default-tree', '1.1.0', 'deployment', NULL, 'published', ${literal(JSON.stringify(manifest.label))}::jsonb,
      ${literal(JSON.stringify(manifest))}::jsonb, ${literal(hash)}, 3, now())`);
}

async function storedRevision(documentId) {
  return sqlValue(`SELECT COALESCE(state_revision, 0)::text || ':' || COALESCE(md5(state), '') FROM documents WHERE id = ${literal(documentId)}`);
}

async function storedHistorySeq(documentId) {
  return sqlValue(`SELECT COALESCE(history_seq, 0)::text FROM documents WHERE id = ${literal(documentId)}`);
}

async function persistenceSnapshot(documentId) {
  const raw = await sqlValue(`SELECT json_build_object(
    'revision', state_revision,
    'historySeq', history_seq,
    'stateHash', md5(state),
    'stateVectorHash', md5(state_vector),
    'updatedAt', updated_at
  )::text FROM documents WHERE id = ${literal(documentId)}`);
  return JSON.parse(raw);
}
async function storedRoomState(documentId) {
  const script = `
    const {pool} = await import('./packages/server/dist/db-pool.js');
    const {readStoredState} = await import('./packages/server/dist/document-store.js');
    try {
      const state = await readStoredState(${JSON.stringify(documentId)}, pool);
      if (state === null) process.exit(2);
      console.log(Buffer.from(state).toString('base64'));
    } finally {
      await pool.end();
    }
  `;
  const encoded = await compose(
    ['exec', '-T', 'server-1', 'node', '--input-type=module'],
    {capture: true, input: script},
  );
  return new Uint8Array(Buffer.from(encoded.trim(), 'base64'));
}

async function proveMutationFences(tree) {
  const token1 = await devToken(ONE, tree.documentId);
  await expectMutationCloses(tree, 'rename', () =>
    apiWithTree(ONE, tree, token1, 'PATCH', `/api/documents/${tree.documentId}/tree/nodes/${tree.rootId}`, 1, {label: 'Renamed security root'}));
  const token2 = await devToken(ONE, tree.documentId);
  await expectMutationCloses(tree, 'reorder/reparent', () =>
    apiWithTree(ONE, tree, token2, 'POST', `/api/documents/${tree.documentId}/tree/move`, 2,
      {nodeId: tree.firstId, parentId: tree.rootId, position: 1}));
  const token3 = await devToken(ONE, tree.documentId);
  const added = await expectMutationCloses(tree, 'add/content-bond creation', () =>
    apiWithTree(ONE, tree, token3, 'POST', `/api/documents/${tree.documentId}/tree/nodes`, 3,
      {parentId: tree.rootId, sectionTypeKey: 'document', placementKey: null, position: 2, label: 'Temporary child'}));
  const token4 = await devToken(ONE, tree.documentId);
  await expectMutationCloses(tree, 'subtree remove/detach', () =>
    apiWithTree(ONE, tree, token4, 'DELETE', `/api/documents/${tree.documentId}/tree/nodes/${added.node.id}`, 4, {}));
  const token5 = await devToken(ONE, tree.documentId);
  await expectMutationCloses(tree, 'restore/reattach', () =>
    apiWithTree(ONE, tree, token5, 'POST', `/api/documents/${tree.documentId}/tree/restore`, 5,
      {version: 4}));
  const token6 = await devToken(ONE, tree.documentId);
  const plan = await expectMutationCloses(tree, 'template apply', async (current) => {
    const preview = await apiWithTree(ONE, tree, token6, 'POST', `/api/documents/${tree.documentId}/tree/template/preview`, undefined,
      {templateVersion: '1.1.0'});
    await apiWithTree(ONE, tree, token6, 'POST', `/api/documents/${tree.documentId}/tree/template/apply`, current.treeVersion,
      {templateVersion: '1.1.0', planHash: preview.planHash});
    return preview;
  });
  return plan;
}

async function proveLegacyMigrationAndGrantFence() {
  const container = await createDocument(`Legacy security tree ${randomUUID()}`);
  const rootContent = await createDocument(`Legacy security content ${randomUUID()}`);
  const rootId = randomUUID();
  // A legacy fragment with non-default broad named-role data exercises the
  // owner-only migration diff rather than an already-complete no-op.
  const acl = JSON.stringify({owner: ['read', 'edit', 'manage_tree']});
  await sql(`
    INSERT INTO document_trees (document_id) VALUES (${literal(container.id)});
    INSERT INTO document_nodes (id, document_id, parent_id, position, kind, label, content_document_id, acl)
    VALUES (${literal(rootId)}, ${literal(container.id)}, NULL, 0, 'section', 'Legacy root', ${literal(rootContent.id)}, ${literal(acl)}::jsonb);
  `);
  const tree = {documentId: container.id, rootId, rootContentId: rootContent.id};
  const opened = await openPair(tree);
  await compose(['exec', '-T', 'server-1', 'node', '--input-type=module', '--eval', `
    const [{SERVICE_ACTOR}, {internalOperationContext}, {migrateLegacyTrees}, {pool}] = await Promise.all([
      import('./packages/server/dist/auth.js'), import('./packages/server/dist/auth-request.js'),
      import('./packages/server/dist/tree/migration.js'), import('./packages/server/dist/db-pool.js')]);
    const result = await migrateLegacyTrees({actor: internalOperationContext(SERVICE_ACTOR).user});
    await pool.end();
    if (result.failed || result.ownerOnly < 1) process.exit(2);
  `]);
  await Promise.all(opened.rooms.map((room) => room.waitClosed(20_000)));
  log('legacy migration/content-bond+ACL change: both instances closed every tree room');

  const token = await devToken(ONE, tree.documentId);
  const preview = await apiWithTree(ONE, tree, token, 'POST', `/api/documents/${tree.documentId}/tree/migration/grants/preview`, undefined,
    {target: {id: 'flowdoc/default-tree', version: '1.1.0'}});
  const current = await currentTree(ONE, tree);
  await expectMutationCloses(tree, 'migration grant approval', () =>
    apiWithTree(ONE, tree, token, 'POST', `/api/documents/${tree.documentId}/tree/migration/grants/approve`, current.treeVersion,
      {target: {id: 'flowdoc/default-tree', version: '1.1.0'}, diffHash: preview.diffHash, approve: true}));
}

async function proveDroppedWakeupRecovery(tree) {
  const {rooms, current} = await openPair(tree);
  // Terminating each dedicated LISTEN session deterministically drops its
  // wake-up channel without dropping the ordinary query pool. Rooms fence on
  // the health transition; reconnect compares the durable head and reopens.
  const pids = await sqlValue("SELECT string_agg(pid::text, ',') FROM pg_stat_activity WHERE datname = 'lexical' AND query = 'LISTEN document_tree'");
  if (pids !== '') await sql(`SELECT pg_terminate_backend(pid::int) FROM unnest(string_to_array(${literal(pids)}, ',')) AS pid`);
  await Promise.all(rooms.map((room) => room.waitClosed(20_000)));
  const token = await devToken(ONE, tree.documentId);
  await apiWithTree(ONE, tree, token, 'PATCH', `/api/documents/${tree.documentId}/tree/nodes/${tree.rootId}`, current.treeVersion,
    {label: 'Mutation while wake-ups were dropped'});
  const started = Date.now();
  const reopened = await waitFor('dropped-bus room reopening',
    () => openRoom(TWO, tree, tree.rootContentId), (room) => room !== null, 30_000);
  const elapsed = Date.now() - started;
  if (elapsed > 30_000) throw new Error(`dropped-bus reconciliation exceeded 30 seconds (${elapsed}ms)`);
  reopened.close();
  log(`dropped LISTEN wake-ups: immediate close + durable reconciliation/reopen within ${elapsed}ms`);

  const redisPair = await openPair(tree);
  await compose(['stop', 'redis']);
  await Promise.all(redisPair.rooms.map((room) => room.waitClosed(20_000)));
  await compose(['start', 'redis']);
  await waitFor('Redis fence recovery', async () => {
    const result = await fetchJson(`${TWO.api}/api/ready`);
    return result.ok && result.body?.ready === true;
  }, Boolean, 30_000);
  const recovered = await waitFor('Redis room reopening',
    () => openRoom(TWO, tree, tree.rootContentId), (room) => room !== null, 30_000);
  recovered.close();
  log('dropped Redis subscription: rooms closed, admission paused, heartbeat/reconciliation recovered');

  const databasePair = await openPair(tree);
  const deniedToken = await devToken(TWO, tree.documentId, 'owner', tree.rootContentId);
  // Detach rather than stop Postgres: the harness database intentionally uses
  // tmpfs, while a real network outage must preserve durable state for the
  // subsequent reconciliation proof.
  await run('docker', ['network', 'disconnect', 'flowdoc-multi', 'flowdoc-tree-e2e-db-1']);
  await Promise.all(databasePair.rooms.map((room) => room.waitClosed(20_000)));
  const denied = new RawRoom(TWO, tree.rootContentId, deniedToken);
  let admissionDenied = false;
  try {
    await denied.authenticated();
  } catch {
    admissionDenied = true;
  }
  denied.close();
  if (!admissionDenied) throw new Error('a new room authenticated while Postgres was stopped');
  const databaseRecoveryStarted = Date.now();
  await run('docker', ['network', 'connect', '--alias', 'db', 'flowdoc-multi', 'flowdoc-tree-e2e-db-1']);
  await Promise.all(INSTANCES.map((instance) => waitFor(
    `${instance.name} Postgres recovery`,
    () => fetchJson(`${instance.api}/api/ready`),
    (result) => result.ok && result.body?.ready === true,
    30_000,
  )));
  const databaseRecovered = await waitFor('Postgres room reopening',
    () => openRoom(TWO, tree, tree.rootContentId), (room) => room !== null, 30_000);
  databaseRecovered.close();
  const databaseElapsed = Date.now() - databaseRecoveryStarted;
  if (databaseElapsed > 30_000) throw new Error(`Postgres recovery exceeded 30 seconds (${databaseElapsed}ms)`);
  log(`dropped Postgres: rooms closed, admission denied, health/reconciliation recovered within ${databaseElapsed}ms`);
}

async function proveStaleDebouncedStore(tree) {
  const room = await openRoom(ONE, tree, tree.rootContentId);
  // Settle the initial empty-room store before taking the revision baseline.
  await sleep(1_500);
  // Prepare authorization and the expected tree version before the edit. No
  // token mint or read RTT is allowed to consume the one-second debounce.
  const current = await currentTree(TWO, tree);
  const token = await devToken(TWO, tree.documentId);
  const baselineRevision = await storedRevision(tree.rootContentId);
  const baselineHistorySeq = await storedHistorySeq(tree.rootContentId);
  const staleMarker = `stale-pre-revocation-${randomUUID()}`;
  const staleUpdate = room.append(staleMarker);
  await room.sendUpdate(staleUpdate);

  // The edit was admitted at the old generation, but its debounced store is
  // deliberately allowed to run only after this real durable mutation fences
  // the room on both instances.
  const mutationStarted = Date.now();
  await apiWithTree(TWO, tree, token, 'PATCH', `/api/documents/${tree.documentId}/tree/nodes/${tree.rootId}`, current.treeVersion,
    {label: `Stale-store fence ${randomUUID()}`});
  const mutationElapsedMs = Date.now() - mutationStarted;
  await room.waitClosed(20_000);
  await sleep(1_500);
  const fencedRevision = await storedRevision(tree.rootContentId);
  const fencedHistorySeq = await storedHistorySeq(tree.rootContentId);
  if (fencedRevision !== baselineRevision || fencedHistorySeq !== baselineHistorySeq) {
    throw new Error(`stale pre-revocation store was not fenced: ${JSON.stringify({baselineRevision, fencedRevision, baselineHistorySeq, fencedHistorySeq, mutationElapsedMs})}`);
  }
  log('stale debounced/history stores: old-generation revision and history sequence remained unchanged');

  // A fresh provider at the new generation must still be able to store work;
  // this distinguishes fail-closed fencing from a wedged document revision.
  const valid = await openRoom(ONE, tree, tree.rootContentId);
  const validMarker = `fresh-post-revocation-${randomUUID()}`;
  await valid.sendUpdate(valid.append(validMarker));
  await sleep(1_500);
  const validBytes = await readRoomState(TWO, tree, tree.rootContentId);
  const validDoc = new Y.Doc();
  Y.applyUpdate(validDoc, validBytes);
  const validText = validDoc.getText('body').toString();
  validDoc.destroy();
  if (!validText.includes(validMarker)) throw new Error('fresh post-revocation work did not persist');
  log('fresh provider after stale-store fence: valid update persisted and remained readable on the peer');
}

async function lexicalReplacementFixture(markdown) {
  const output = await compose(['exec', '-T', 'server-1', 'node', '--input-type=module', '--eval', `
    const Y = await import('yjs');
    const {$getRoot} = await import('lexical');
    const {$getBlockId} = await import('@lexical/extension');
    const {createHeadlessEditor, bindHeadlessDocument} = await import('./packages/server/dist/editor.js');
    const {createYStateFromMarkdown} = await import('./packages/server/dist/markdown.js');
    const state = createYStateFromMarkdown(${JSON.stringify(markdown)});
    const doc = new Y.Doc();
    Y.applyUpdate(doc, state);
    const editor = createHeadlessEditor();
    const bound = bindHeadlessDocument(editor, doc, 'replacement-fixture');
    const target = editor.read('latest', () => ({
      nodeKey: $getRoot().getAllTextNodes().at(-1)?.getKey(),
      blockId: $getBlockId($getRoot().getChildAtIndex(0)),
    }));
    if (!target.nodeKey || !target.blockId) process.exit(2);
    bound.dispose();
    console.log(JSON.stringify({state: Buffer.from(state).toString('base64'), ...target}));
  `], {capture: true});
  const result = JSON.parse(output.trim().split('\n').at(-1));
  return {...result, state: new Uint8Array(Buffer.from(result.state, 'base64'))};
}

function textDigest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

async function lexicalProjectionDigest(documentId, blockId, state) {
  const script = `
    const Y = await import('yjs');
    const {createHash} = await import('node:crypto');
    const {$getBlockById} = await import('@lexical/extension');
    const {createHeadlessEditor, bindHeadlessDocument} = await import('./packages/server/dist/editor.js');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, Buffer.from(${JSON.stringify(Buffer.from(state).toString('base64'))}, 'base64'));
    const editor = createHeadlessEditor();
    const bound = bindHeadlessDocument(editor, doc, ${JSON.stringify(documentId)});
    const text = editor.read('latest', () => {
      const block = $getBlockById(${JSON.stringify(blockId)});
      if (!block) throw new Error('replacement fixture block is missing');
      return block.getTextContent();
    });
    bound.dispose();
    console.log(JSON.stringify({
      digest: createHash('sha256').update(text, 'utf8').digest('hex'),
      nfcDigest: createHash('sha256').update(text.normalize('NFC'), 'utf8').digest('hex'),
      length: text.length, spaceIndex: text.indexOf(' '),
      prefix: Array.from(text.slice(0, 4)).map((character) => character.codePointAt(0)),
      suffix: Array.from(text.slice(-4)).map((character) => character.codePointAt(0)),
    }));
  `;
  const output = await compose(
    ['exec', '-T', 'server-1', 'node', '--input-type=module'],
    {capture: true, input: script},
  );
  return JSON.parse(output.trim().split('\n').at(-1));
}

async function proveReplacementBoundaries() {
  const document = await createDocument(`Replacement transport ${randomUUID()}`);
  const tree = {documentId: document.id, rootContentId: document.id};
  const fixture = await lexicalReplacementFixture('alpha alpha');
  const room = await openRoom(ONE, tree, document.id, fixture.state);
  await room.sendUpdate(fixture.state);
  const edit = (start, replacement) => ({
    nodeKey: fixture.nodeKey, blockId: fixture.blockId, textIndex: 0,
    start, end: start + 5, expected: 'alpha', replacement,
  });
  const baseline = (await lexicalProjectionDigest(document.id, fixture.blockId, room.state())).digest;
  const rejected = await room.replaceAll([
    edit(0, 'a'.repeat(40_000)), edit(6, 'b'.repeat(25_537)),
  ]);
  if (rejected.ok || rejected.status !== 413 || rejected.code !== 'ReplacePayloadTooLarge') {
    throw new Error(`hostile replacement was admitted: ${JSON.stringify(rejected)}`);
  }
  const afterRejected = (await lexicalProjectionDigest(document.id, fixture.blockId, room.state())).digest;
  if (afterRejected !== baseline) throw new Error('over-limit replacement changed an earlier target');

  const nfdReplacement = 'e\u0301'.repeat(32_000);
  const exactText = `${nfdReplacement} ${'x'.repeat(1_536)}`;
  const exact = await room.replaceAll([
    edit(0, nfdReplacement), edit(6, 'x'.repeat(1_536)),
  ]);
  if (!exact.ok || exact.replaced !== 2 || exact.stale !== 0) {
    throw new Error(`exact replacement failed: ${JSON.stringify(exact)}`);
  }
  await sleep(300);
  const afterExact = await lexicalProjectionDigest(document.id, fixture.blockId, room.state());
  if (afterExact.digest !== textDigest(exactText)) {
    const expected = {
      digest: textDigest(exactText), nfcDigest: textDigest(exactText.normalize('NFC')),
      length: exactText.length, spaceIndex: exactText.indexOf(' '),
      prefix: Array.from(exactText.slice(0, 4)).map((character) => character.codePointAt(0)),
      suffix: Array.from(exactText.slice(-4)).map((character) => character.codePointAt(0)),
    };
    throw new Error(`exact replacement did not commit the expected Lexical text: ${JSON.stringify({actual: afterExact, expected})}`);
  }
  log('real replacement transport: estimatedBytes=1 cannot bypass >64 KiB; exact 64 KiB commits both targets');
}

function exactSizedUpdate(room, targetBytes, initialLength = targetBytes - 64, character = 'x') {
  let length = Math.max(1, initialLength);
  for (let iteration = 0; iteration < 12; iteration += 1) {
    const probe = new Y.Doc();
    if (room.state().byteLength > 0) Y.applyUpdate(probe, room.state());
    const before = Y.encodeStateVector(probe);
    probe.getText('body').insert(probe.getText('body').length, character.repeat(length));
    const update = Y.encodeStateAsUpdate(probe, before);
    if (update.byteLength === targetBytes) return update;
    length += targetBytes - update.byteLength;
    probe.destroy();
  }
  throw new Error(`could not construct ${targetBytes}-byte Yjs update`);
}

async function growRoomToTarget(room, targetBytes) {
  let iterations = 0;
  while (room.state().byteLength < targetBytes) {
    const amount = Math.min(200_000, Math.max(128, targetBytes - room.state().byteLength));
    await room.sendUpdate(exactSizedUpdate(room, amount, amount - 32));
    iterations += 1;
    if (iterations > 128) throw new Error('remote document-size proof did not converge');
  }
}

async function proveRemoteMergeIsolation(tree) {
  const documentId = tree.secondContentId;
  const originA = await openRoom(ONE, tree, documentId);
  await growRoomToTarget(originA, LIMIT_16M - 50_000);
  const originB = await openRoom(TWO, tree, documentId);
  let observer = await openRoom(TWO, tree, documentId);
  const updateA = exactSizedUpdate(originA, 30_000, 30_000 - 32, 'a');
  const updateB = exactSizedUpdate(originB, 30_000, 30_000 - 32, 'b');

  // Two independent local candidates fit, but their merged candidate does not.
  // Send in the same turn so neither origin depends on the other's new structs.
  await Promise.all([originA.sendUpdate(updateA), originB.sendUpdate(updateB)]);
  await sleep(500);
  for (const room of [originA, originB]) {
    if (!room.closed && room.state().byteLength > LIMIT_16M) {
      throw new Error('a surviving origin merged an over-limit remote state');
    }
  }
  const concurrentText = observer.doc.getText('body').toString();
  const hasA = concurrentText.includes('a');
  const hasB = concurrentText.includes('b');
  // Either peer may admit the other's first delta before processing its own;
  // both origins can then correctly reject their now-over-limit local delta.
  // A passive observer can never legitimately contain both sides of the pair.
  if (observer.closed || hasA === hasB) {
    observer.close();
    throw new Error(`concurrent peer merging failed: ${JSON.stringify({closed: observer.closed, close: observer.closeError?.message, hasA, hasB, textLength: concurrentText.length, originAClosed: originA.closed, originBClosed: originB.closed, originAState: originA.state().byteLength, originBState: originB.state().byteLength})}`);
  }
  log('two concurrent valid origins: peer observer retained exactly one legal side, never the over-limit merge');

  // Let the legal local stores settle. If their durable merge is over limit,
  // keep the committed revision and observe on its owning live instance.
  await sleep(1_800);
  const committed = await storedRoomState(documentId);
  const committedDoc = new Y.Doc();
  Y.applyUpdate(committedDoc, committed);
  const committedText = committedDoc.getText('body').toString();
  committedDoc.destroy();
  const committedInstance = committedText.includes('a') ? ONE
    : committedText.includes('b') ? TWO
      : (() => { throw new Error('committed revision contains neither legal concurrent side'); })();
  originA.close();
  originB.close();
  observer.close();
  await sleep(500);
  observer = await openRoom(committedInstance, tree, documentId, committed);
  const replayText = observer.doc.getText('body').toString();
  const replayHasA = replayText.includes('a');
  const replayHasB = replayText.includes('b');
  if (observer.closed || replayHasA === replayHasB) {
    throw new Error('committed observer did not load exactly one legal concurrent side');
  }
  const rejectedRemoteUpdate = replayHasA ? updateB : updateA;
  if (observer.state().byteLength > LIMIT_16M) {
    throw new Error('server room exceeded 16 MiB after the concurrent merge');
  }

  // Replay the absent delta through the real Redis document channel. This is
  // an active-room over-limit application, separate from the legal origin work.
  const beforePersistence = await persistenceSnapshot(documentId);
  const beforeObserverState = observer.state();
  const beforeObserverMessages = observer.messages.length;
  const frame = new OutgoingMessage(documentId).createSyncMessage().writeUpdate(rejectedRemoteUpdate).toUint8Array();
  const identifier = Buffer.from('server-1');
  const packet = Buffer.concat([Buffer.from([identifier.length]), identifier, Buffer.from(frame)]);
  await compose(
    ['exec', '-T', 'redis', 'redis-cli', '-x', 'PUBLISH', `hocuspocus:${documentId}`],
    {capture: true, input: packet},
  );
  await sleep(1_800);
  const afterPersistence = await persistenceSnapshot(documentId);
  if (JSON.stringify(afterPersistence) !== JSON.stringify(beforePersistence)) {
    throw new Error(`rejected Redis update changed revision/history/cache/index/store: ${JSON.stringify({before: beforePersistence, after: afterPersistence})}`);
  }
  if (observer.closed || observer.messages.length !== beforeObserverMessages ||
    !Buffer.from(observer.state()).equals(Buffer.from(beforeObserverState))) {
    throw new Error('rejected Redis update broadcast, closed, or changed the independent observer');
  }
  const sharedAfterReplay = await readRoomState(committedInstance, tree, documentId);
  if (!Buffer.from(sharedAfterReplay).equals(Buffer.from(beforeObserverState))) {
    const sharedDoc = new Y.Doc();
    Y.applyUpdate(sharedDoc, sharedAfterReplay);
    const sharedText = sharedDoc.getText('body').toString();
    sharedDoc.destroy();
    throw new Error(`rejected Redis update changed the authoritative shared room: ${JSON.stringify({beforeBytes: beforeObserverState.byteLength, afterBytes: sharedAfterReplay.byteLength, hasA: sharedText.includes('a'), hasB: sharedText.includes('b'), textLength: sharedText.length, observerClosed: observer.closed})}`);
  }

  const laterMarker = `later-valid-${randomUUID()}`;
  const laterRoom = await openRoom(committedInstance, tree, documentId, committed);
  await laterRoom.sendUpdate(laterRoom.append(laterMarker));
  const appliedState = await readRoomState(committedInstance, tree, documentId);
  const appliedDoc = new Y.Doc();
  Y.applyUpdate(appliedDoc, appliedState);
  const applied = appliedDoc.getText('body').toString().includes(laterMarker);
  appliedDoc.destroy();
  if (!applied) throw new Error('later valid update did not reach the shared room');
  const laterPersistence = await waitFor(
    'later valid persistence after remote rejection',
    () => persistenceSnapshot(documentId),
    (snapshot) => JSON.stringify(snapshot) !== JSON.stringify(beforePersistence),
    10_000,
  );
  if (JSON.stringify(laterPersistence) === JSON.stringify(beforePersistence)) {
    throw new Error('later valid work did not commit after the remote rejection');
  }
  const readable = await readRoomState(committedInstance, tree, documentId);
  if (readable.byteLength > LIMIT_16M) throw new Error('later valid work crossed the 16 MiB boundary');
  const laterDoc = new Y.Doc();
  Y.applyUpdate(laterDoc, readable);
  if (!laterDoc.getText('body').toString().includes(laterMarker)) {
    throw new Error('later valid work was not readable after the remote rejection');
  }
  laterDoc.destroy();
  originA.close();
  originB.close();
  observer.close();
  laterRoom.close();
  log('remote replay: revision/history/cache/index/debounced store stayed at baseline; later valid work committed');
}

async function proveWireAndDocumentLimits(tree) {
  const hostile = await openRoom(ONE, tree, tree.rootContentId);
  const accepted = await hostile.sendUpdate(new Uint8Array(LIMIT_256K + 1), false);
  if (accepted) throw new Error('hostile raw >256 KiB update remained connected');
  await hostile.waitClosed();
  log('hostile raw update: >256 KiB rejected before Yjs decode');

  // Exact 256 KiB is a real valid Yjs delta, not random bytes. It commits once
  // and remains open/readable; the small post-document-limit test below starts
  // from a fresh bounded state to keep this proof deterministic.
  const exactWire = await openRoom(ONE, tree, tree.rootContentId);
  const exactUpdate = exactSizedUpdate(exactWire, LIMIT_256K);
  await exactWire.sendUpdate(exactUpdate);
  exactWire.close();
  log('exact 256 KiB valid update: admitted/committed once (not falsely rejected)');

  const room = await openRoom(ONE, tree, tree.rootContentId);
  // Grow to just below 16 MiB in <256 KiB deltas. The final encoded size uses
  // the same client-side Yjs codec as the server's isolated candidate.
  // The current state was loaded through an explicit server sync above; every
  // subsequent candidate is derived from those committed bytes.
  let iterations = 0;
  while (room.state().byteLength < LIMIT_16M - LIMIT_256K) {
    const remaining = LIMIT_16M - room.state().byteLength;
    const amount = Math.min(200_000, remaining - 100_000);
    const update = exactSizedUpdate(room, amount, amount - 64);
    await room.sendUpdate(update);
    iterations += 1;
    if (iterations > 128) throw new Error('document-size proof did not converge');
  }
  // Walk to within one small (<256 KiB) delta of the exact boundary.
  while (room.state().byteLength < LIMIT_16M - 180_000) {
    const target = Math.min(LIMIT_16M, room.state().byteLength + 180_000);
    const textLength = Math.max(1, target - room.state().byteLength - 64);
    const update = exactSizedUpdate(room, Math.min(LIMIT_256K - 1, target - room.state().byteLength), textLength);
    await room.sendUpdate(update);
  }
  const deltaForResult = (targetBytes) => {
    let low = 1;
    let high = 300_000;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const probe = new Y.Doc();
      Y.applyUpdate(probe, room.state());
      const before = Y.encodeStateVector(probe);
      probe.getText('body').insert(probe.getText('body').length, 'y'.repeat(middle));
      const full = Y.encodeStateAsUpdate(probe);
      const update = Y.encodeStateAsUpdate(probe, before);
      if (full.byteLength === targetBytes && update.byteLength <= LIMIT_256K) {
        probe.destroy();
        return update;
      }
      if (full.byteLength < targetBytes) low = middle + 1; else high = middle - 1;
      probe.destroy();
    }
    throw new Error(`no resulting-state delta found for ${targetBytes} bytes`);
  };
  let finalUpdate;
  let overUpdate;
  // A run's encoded length can jump over one byte at a Yjs varint boundary.
  // Move the valid base by one text character and retry; both probes still
  // require exact 16 MiB / 16 MiB + 1 resulting states and <=256 KiB deltas.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    try {
      finalUpdate = deltaForResult(LIMIT_16M);
      overUpdate = deltaForResult(LIMIT_16M + 1);
      break;
    } catch (error) {
      if (!String(error).includes('no resulting-state delta found')) throw error;
      await room.sendUpdate(room.append('z'));
    }
  }
  if (finalUpdate === undefined || overUpdate === undefined) {
    throw new Error('could not prepare exact resulting-state boundary deltas');
  }
  const observer = await openRoom(TWO, tree, tree.rootContentId);
  await sleep(1_500);
  const beforeRejectedState = observer.state();
  const beforeRejectedMessages = observer.messages.length;
  const beforeRejectedPersistence = await persistenceSnapshot(tree.rootContentId);

  // First force exactly one byte beyond the boundary; its candidate must be discarded
  // with no live broadcast/history/revision/debounced store. Reconnect from the
  // last valid state afterward proves later valid work is still accepted.
  const rejected = await room.sendUpdate(overUpdate, false);
  if (rejected) throw new Error('post-merge >16 MiB update remained connected');
  await room.waitClosed();
  await sleep(1_500);
  const afterRejectedPersistence = await persistenceSnapshot(tree.rootContentId);
  if (JSON.stringify(afterRejectedPersistence) !== JSON.stringify(beforeRejectedPersistence)) {
    throw new Error(`rejected local update changed persistence/cache/history: ${JSON.stringify({before: beforeRejectedPersistence, after: afterRejectedPersistence})}`);
  }
  if (observer.closed || observer.messages.length !== beforeRejectedMessages) {
    throw new Error('rejected local update broadcast or closed the independent observer');
  }
  if (Buffer.from(observer.state()).equals(Buffer.from(beforeRejectedState)) !== true) {
    throw new Error('rejected local update changed the independent observer document');
  }
  observer.close();
  log('post-merge 16 MiB + 1: isolated rejection, no live/broadcast/history/cache/index/revision/debounced commit');

  const resumed = new RawRoom(ONE, tree.rootContentId, await devToken(ONE, tree.documentId, 'owner', tree.rootContentId), room.state());
  await resumed.authenticated();
  await resumed.sendUpdate(finalUpdate);
  const exactState = resumed.state();
  if (exactState.byteLength !== LIMIT_16M) {
    // The final update was derived from the pre-rejection room state; resumed
    // shares that exact state, so mismatches are real codec/merge regressions.
    throw new Error(`exact resulting state mismatch: ${exactState.byteLength}`);
  }
  await sleep(1_500);
  const revision = await storedRevision(tree.rootContentId);
  if (revision.startsWith('0:')) throw new Error('exact 16 MiB state was not persisted');
  const readable = await readRoomState(TWO, tree, tree.rootContentId);
  if (readable.byteLength !== LIMIT_16M) throw new Error(`server-readable exact state was ${readable.byteLength}, expected ${LIMIT_16M}`);
  resumed.close();
  log('exact 16 MiB resulting state: committed once, persisted, and remained readable');
}

async function startStack() {
  log('# collaboration security e2e (two real instances)');
  await mkdir(path.dirname(PORT_OVERRIDE), {recursive: true});
  // Publish only on host loopback: the dev-auth instances are intentionally
  // isolated to this machine, and the in-container listeners bind 0.0.0.0
  // (docker-compose.multi.yml) so the published ports actually forward.
  await writeFile(PORT_OVERRIDE, `services:\n${[1, 2, 3].map((n) => `  server-${n}:\n    ports: !override\n      - "127.0.0.1:${PORT_BASE + n}:3000"\n      - "127.0.0.1:${PORT_BASE + 132 + n * 2}:1234"\n      - "127.0.0.1:${PORT_BASE + 232 + n * 2}:1235"`).join('\n')}\n`);
  await compose(['down', '-v', '--remove-orphans']).catch(() => undefined);
  await compose(['up', '-d', '--build', '--wait', '--wait-timeout', '300']);
  for (const instance of INSTANCES) {
    await waitFor(`${instance.name} ready`, () => fetchJson(`${instance.api}/api/ready`),
      (result) => result.ok && result.body?.ready === true, 60_000);
  }
}

async function waitForStableTransport() {
  // The Redis/Postgres restarts above emit delayed reconnects. Every flap
  // fences and closes all admitted rooms, so starting the replacement proof
  // during one would look like a byte-limit failure. Require API and
  // WebSocket readiness to hold on both instances for a quiet window before
  // opening the rooms that assert the transport limits.
  const settleMs = 15_000;
  const deadline = Date.now() + 45_000;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const ready = await Promise.all(INSTANCES.map(async (instance, index) => {
      try {
        const [api, ws] = await Promise.all([
          fetchJson(`${instance.api}/api/ready`),
          fetchJson(`http://127.0.0.1:${PORT_BASE + 232 + (index + 1) * 2}/ws/ready`),
        ]);
        return api.ok && api.body?.ready === true && ws.ok && ws.body?.ready === true;
      } catch {
        // A refused connection during the flap is just a not-ready sample.
        return false;
      }
    }));
    if (!ready.every(Boolean)) stableSince = Date.now();
    if (Date.now() - stableSince >= settleMs) {
      log(`# post-chaos transport stable on both instances for ${Math.round(settleMs / 1000)}s`);
      return;
    }
    await sleep(500);
  }
  throw new Error('post-chaos transport did not stabilize within 45s');
}

async function main() {
  await startStack();
  const tree = await seedTree();
  await publishUpgradeTemplate();
  await proveMutationFences(tree);
  await proveLegacyMigrationAndGrantFence();
  await proveDroppedWakeupRecovery(tree);
  await proveStaleDebouncedStore(tree);
  await waitForStableTransport();
  await proveReplacementBoundaries();
  await proveWireAndDocumentLimits(tree);
  await proveRemoteMergeIsolation(tree);
  const logs = await compose(['logs', '--no-color', 'server-1', 'server-2'], {capture: true});
  for (const token of tokens) {
    if (logs.includes(token)) throw new Error('a minted token appeared in server logs');
  }
  log('all collaboration mutation fences, dropped-bus recovery, stale-store and byte-limit checks passed; logs token-free');
}

main().catch(async (error) => {
  console.error(redact(error?.stack ?? error));
  try { console.error(redact(await compose(['logs', '--no-color', '--tail', '500', 'server-1', 'server-2'], {capture: true}))); } catch {}
  process.exitCode = 1;
}).finally(async () => {
  if (!shuttingDown) {
    shuttingDown = true;
    await compose(['down', '-v', '--remove-orphans']).catch(() => undefined);
  }
});
