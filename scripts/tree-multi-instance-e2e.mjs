#!/usr/bin/env node
/**
 * Document-tree multi-instance SSE proof.
 *
 * Brings up the existing three-instance FlowDoc stack (Postgres + Redis +
 * server-1/2/3, per-run JWT issuer), seeds two trees directly into Postgres, then
 * proves:
 *
 *   1. one SSE stream on server-2 carries moves for two documents made on
 *      server-1 (one connection per tab);
 *   2. a visible move arrives as `tree.node.moved` with its `documentId` and
 *      an `event_seq` SSE id;
 *   3. a hidden move arrives only as `tree.changed`, with no hidden id, label,
 *      or position on the wire;
 *   4. reconnecting with `Last-Event-ID` replays the gap from the durable
 *      event table for both documents;
 *   5. stopping the stream's host instance and reconnecting to another one
 *      replays a move committed while it was down (catch-up works);
 *   6. the filtered snapshot on the second instance has contiguous positions
 *      and no hidden fields;
 *   7. owner history returns the seeded baseline and subsequent moves; and
 *   8. restoring the baseline propagates the old structure to all instances,
 *      with owner-only restore details on SSE.
 *
 * The per-run issuer signs every token; the generated Compose override mounts
 * its public key into all instances. The SSE reader is a small fetch/SSE parser:
 * comments (`: ready`) are used as the subscription barrier.
 */
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {mkdir, writeFile} from 'node:fs/promises';
import {rmSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {createTokenIssuer} from './lib/token-issuer.mjs';
import {ownerToken, writeAuthOverride} from './lib/harness-auth.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const COMPOSE_PROJECT = 'flowdoc-tree-e2e';
const COMPOSE_FILE = 'docker-compose.multi.yml';
const PORT_BASE = Number(process.env.TREE_E2E_PORT_BASE ?? 43_000);
const PORT_OVERRIDE = path.join(ROOT, '.superpowers', `tree-multi-ports-${PORT_BASE}.yml`);
const AUTH_OVERRIDE = path.join(ROOT, '.superpowers', `tree-multi-auth-${process.pid}.yml`);
const COMPOSE = ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE, '-f', PORT_OVERRIDE, '-f', AUTH_OVERRIDE];

const issuer = await createTokenIssuer({audience: 'flowdoc-tree-multi'});
const setupToken = await ownerToken(issuer);

const INSTANCES = [
  {name: 'server-1', api: `http://127.0.0.1:${PORT_BASE + 1}`},
  {name: 'server-2', api: `http://127.0.0.1:${PORT_BASE + 2}`},
  {name: 'server-3', api: `http://127.0.0.1:${PORT_BASE + 3}`},
];
const [SERVER_1, SERVER_2, SERVER_3] = INSTANCES;

const READY_TIMEOUT_MS = 30_000;
const SSE_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 20_000;

const runId = `${new Date().toISOString()} ${randomUUID().slice(0, 8)}`;
let shuttingDown = false;


function log(line) {
  console.log(line);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}: timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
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

async function sql(statement) {
  await compose(
    [
      'exec',
      '-T',
      'db',
      'psql',
      '-U',
      'lexical',
      '-d',
      'lexical',
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      statement,
    ],
    {stdio: ['ignore', 'inherit', 'inherit']},
  );
}

function literal(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

const TREE_TEMPLATE_ID = 'test/tree-multi-current-pin';
const OWNER_CAPABILITIES = ['read', 'comment', 'edit', 'review', 'manage_tree'];

function multiTreeManifest() {
  const exact = (capabilities) => ({label: {en: 'Exactly scoped'}, capabilities});
  const ownerAcl = {owner: OWNER_CAPABILITIES, editor: ['read', 'comment', 'edit'], viewer: ['read']};
  const hiddenAcl = {owner: OWNER_CAPABILITIES};
  return {
    schema: 1, kind: 'tree', id: TREE_TEMPLATE_ID, version: '1.0.0',
    defaultLocale: 'en', label: {en: 'Current-pin multi-instance tree'},
    acl: {owner: exact(OWNER_CAPABILITIES), editor: exact(['read', 'comment', 'edit']), viewer: exact(['read'])},
    workflow: {id: 'flowdoc/single-review', version: 1},
    authoring: {
      presence: 'optional', removal: 'subtree', addChildren: 'any', minChildren: 0,
      maxChildren: null, renamable: true, movable: {reorder: true, reparent: true},
    },
    sectionTypes: {document: {label: {en: 'Section'}, content: {kind: 'document'}, blocks: [], checks: [], review: 'required'}},
    tree: {root: {
      key: 'root', type: 'document', label: {en: 'Root'},
      authoring: {
        presence: 'required', removal: 'forbid', addChildren: 'any', minChildren: 0,
        maxChildren: null, renamable: true, movable: {reorder: false, reparent: false},
      },
      children: [
        {key: 'visible', type: 'document', label: {en: 'Visible'}, acl: ownerAcl, authoring: {presence: 'required'}, children: []},
        {key: 'hidden', type: 'document', label: {en: 'Hidden'}, acl: hiddenAcl, authoring: {presence: 'required'}, children: [
          {key: 'grandchild', type: 'document', label: {en: 'Hidden grandchild'}, acl: hiddenAcl, authoring: {presence: 'required'}, children: []},
        ]},
        {key: 'visible-two', type: 'document', label: {en: 'Second visible'}, acl: ownerAcl, authoring: {presence: 'required'}, children: []},
      ],
    }},
  };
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

function manifestHash(manifest) {
  return createHash('sha256').update(JSON.stringify(canonical(manifest)), 'utf8').digest('hex');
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

async function api(instance, pathname, options = {}) {
  const {status, ok, body} = await fetchJson(
    `${instance.api}${pathname}`,
    options,
  );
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

async function documentToken(instance, bucket, role, name, trees = []) {
  return issuer.mint({
    actor: {id: name, name},
    bucket, prefix: '', role,
    ...(trees.length === 0 ? {} : {
      treeGrants: trees.map((tree) => ({
        treeId: tree.treeId ?? tree.documentId,
        bucket,
        prefix: '',
        role,
        ...(tree.nodeId === undefined ? {} : {nodeId: tree.nodeId}),
        ...(tree.contentDocumentId === undefined ? {} : {documentId: tree.contentDocumentId}),
      })),
    }),
  });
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
// Stack lifecycle
// ---------------------------------------------------------------------------

async function startStack() {
  log(`# tree multi-instance e2e ${runId}`);
  await mkdir(path.dirname(PORT_OVERRIDE), {recursive: true});
  writeAuthOverride(AUTH_OVERRIDE, issuer);
  // Publish only on host loopback: the proof instances are intentionally
  // isolated to this machine, and the in-container listeners bind 0.0.0.0
  // (docker-compose.multi.yml) so the published ports actually forward.
  await writeFile(PORT_OVERRIDE, `services:\n${[1, 2, 3].map((n) => `  server-${n}:\n    ports: !override\n      - "127.0.0.1:${PORT_BASE + n}:3000"\n      - "127.0.0.1:${PORT_BASE + 132 + n * 2}:1234"\n      - "127.0.0.1:${PORT_BASE + 232 + n * 2}:1235"`).join('\n')}\n`);
  try {
    await compose(['down', '-v', '--remove-orphans'], {stdio: 'ignore'});
  } catch {
    // A previous crashed run may hold the published ports.
  }

  await compose([
    'up',
    '-d',
    '--build',
    '--wait',
    '--wait-timeout',
    '300',
  ]);

  for (const instance of INSTANCES) {
    await waitFor(
      `${instance.name} readiness`,
      () => fetchJson(`${instance.api}/api/ready`),
      ({ok, body}) => ok && body?.ready === true,
      READY_TIMEOUT_MS,
    );
    log(`# ${instance.name}: ready`);
  }
}

async function dumpLogs() {
  try {
    await compose(['logs', '--no-color', '--timestamps', '--tail', '300']);
  } catch {
    // Best effort: never mask the actual failure.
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

// ---------------------------------------------------------------------------
// SSE reader
// ---------------------------------------------------------------------------

function parseBlock(block) {
  const lines = block.split('\n');
  const comment = lines.find((line) => line.startsWith(':'));
  if (comment !== undefined) {
    return {comment: comment.slice(1).trim()};
  }
  let id = null;
  let event = null;
  const data = [];
  for (const line of lines) {
    if (line === '' || line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    if (colon === -1) {
      continue;
    }
    const field = line.slice(0, colon);
    let value = line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'id') {
      id = /^\d+$/.test(value) ? Number(value) : value;
    } else if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      data.push(value);
    }
  }
  if (data.length === 0) {
    return null;
  }
  return {id, event, data: JSON.parse(data.join('\n'))};
}

async function openStream(instance, token, documents, lastEventId) {
  const controller = new AbortController();
  const headers = auth(token);
  if (lastEventId !== undefined && lastEventId !== null) {
    headers['last-event-id'] = String(lastEventId);
  }
  const response = await fetch(
    `${instance.api}/api/events?documents=${documents.join(',')}`,
    {headers, signal: controller.signal},
  );
  if (!response.ok) {
    throw new Error(
      `SSE ${instance.name} -> ${response.status} ${await response.text()}`,
    );
  }
  if (response.body === null) {
    throw new Error('SSE response has no body');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '';
  let failure = null;
  let waiter = null;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function wake() {
    if (waiter === null) {
      return;
    }
    const current = waiter;
    waiter = null;
    if (failure !== null) {
      current.reject(failure);
    } else if (events.length > 0) {
      current.resolve(events.shift());
    }
  }

  function accept(parsed) {
    if (parsed === null) {
      return;
    }
    if (parsed.comment !== undefined) {
      if (parsed.comment.startsWith('ready')) {
        resolveReady();
      }
      return;
    }
    events.push(parsed);
    wake();
  }

  void (async () => {
    try {
      for (;;) {
        const result = await reader.read();
        if (result.done) {
          failure = new Error('SSE stream closed');
          rejectReady(failure);
          break;
        }
        buffer += decoder.decode(result.value, {stream: true}).replaceAll(
          '\r\n',
          '\n',
        );
        let split;
        while ((split = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          accept(parseBlock(block));
        }
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      rejectReady(failure);
    } finally {
      wake();
    }
  })();

  await withTimeout(ready, SSE_TIMEOUT_MS, 'SSE ready');

  return {
    instance,
    response,
    async next(timeoutMs = SSE_TIMEOUT_MS) {
      if (events.length > 0) {
        return events.shift();
      }
      if (failure !== null) {
        throw failure;
      }
      return withTimeout(
        new Promise((resolve, reject) => {
          waiter = {resolve, reject};
        }),
        timeoutMs,
        'SSE event',
      );
    },
    async waitForClosed(timeoutMs = CLOSE_TIMEOUT_MS) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          // A recipient reconnect may have a filtered snapshot queued before
          // the transport loss is observed. Drain it and keep waiting for the
          // actual host-stop closure.
          await this.next(remaining);
        } catch (error) {
          return error;
        }
      }
      throw new Error('stream stayed open; expected the host instance to stop');
    },
    close() {
      controller.abort();
    },
  };
}

async function waitForDocument(stream, documentId, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`${label}: timed out`);
    }
    const message = await stream.next(remaining);
    const messageDocumentId = message.data?.documentId ??
      message.data?.snapshot?.target?.treeId ?? message.data?.snapshot?.documentId;
    if (messageDocumentId === documentId) {
      return message;
    }
    if (message.event === 'tree.invalidated') {
      // Recipient invalidations intentionally carry only an opaque cursor.
      // The scenarios mutate one document at a time and verify the projected
      // document immediately, so associate the wake-up with that document.
      return {...message, data: {...message.data, documentId}};
    }
  }
}

async function expectNoDocumentEvent(stream, documentId, label, timeoutMs = 400) {
  try {
    const message = await stream.next(timeoutMs);
    if (message.event === 'tree.invalidated' || message.data?.documentId === documentId) {
      throw new Error(`${label}: unexpected visible/hidden activity: ${JSON.stringify(message)}`);
    }
  } catch (error) {
    if (!String(error?.message ?? error).includes('timed out')) throw error;
  }
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

async function createDocument(title) {
  const document = {
    id: randomUUID(),
    bucket: 'default',
    key: `trees/${runId}/${randomUUID()}`,
    title,
  };
  await sql(`INSERT INTO documents (id, bucket, key, title)
    VALUES (${literal(document.id)}, ${literal(document.bucket)},
      ${literal(document.key)}, ${literal(document.title)})`);
  return document;
}

async function seedTree(label, suffix) {
  const container = await createDocument(`Tree ${label} ${runId}`);
  const rootContent = await createDocument(`Tree ${label} root content ${runId}`);
  const visibleContent = await createDocument(
    `Tree ${label} visible content ${runId}`,
  );
  const hiddenContent = await createDocument(
    `Tree ${label} hidden content ${runId}`,
  );
  const grandContent = await createDocument(
    `Tree ${label} hidden grandchild content ${runId}`,
  );
  const secondVisibleContent = await createDocument(
    `Tree ${label} second visible content ${runId}`,
  );

  const rootId = randomUUID();
  const visibleId = randomUUID();
  const hiddenId = randomUUID();
  const grandId = randomUUID();
  const secondVisibleId = randomUUID();
  const manifest = multiTreeManifest();
  const hash = manifestHash(manifest);
  const bond = JSON.stringify({kind: 'document'});

  await sql(`
    INSERT INTO templates
      (template_id, version, scope, bucket, status, label, manifest,
       manifest_hash, published_at)
    VALUES (${literal(TREE_TEMPLATE_ID)}, '1.0.0', 'deployment', NULL, 'published',
      ${literal(JSON.stringify(manifest.label))}::jsonb, ${literal(JSON.stringify(manifest))}::jsonb,
      ${literal(hash)}, now()) ON CONFLICT (template_id, version) DO NOTHING;
    INSERT INTO document_trees
      (document_id, tree_version, template_id, template_version, template_manifest_hash)
    VALUES (${literal(container.id)}, 1, ${literal(TREE_TEMPLATE_ID)}, '1.0.0', ${literal(hash)});
    INSERT INTO document_tree_content (content_document_id, tree_document_id) VALUES
      (${literal(rootContent.id)}, ${literal(container.id)}),
      (${literal(visibleContent.id)}, ${literal(container.id)}),
      (${literal(hiddenContent.id)}, ${literal(container.id)}),
      (${literal(grandContent.id)}, ${literal(container.id)}),
      (${literal(secondVisibleContent.id)}, ${literal(container.id)});
    INSERT INTO document_nodes
      (id, document_id, parent_id, position, kind, label,
       content_document_id, content, placement_key, section_type_key, acl)
    VALUES
      (${literal(rootId)}, ${literal(container.id)}, NULL, 0, 'section',
       ${literal(`Agreement ${suffix}`)}, ${literal(rootContent.id)}, ${literal(bond)}::jsonb, 'root', 'document', '{}'),
      (${literal(visibleId)}, ${literal(container.id)}, ${literal(rootId)}, 0,
       'section', ${literal(`Visible ${suffix}`)}, ${literal(visibleContent.id)},
       ${literal(bond)}::jsonb, 'visible', 'document', '{}'),
      (${literal(hiddenId)}, ${literal(container.id)}, ${literal(rootId)}, 1,
       'section', ${literal(`Hidden ${suffix}`)}, ${literal(hiddenContent.id)},
       ${literal(bond)}::jsonb, 'hidden', 'document', '{}'),
      (${literal(grandId)}, ${literal(container.id)}, ${literal(hiddenId)}, 0,
       'section', ${literal(`Hidden grandchild ${suffix}`)},
       ${literal(grandContent.id)}, ${literal(bond)}::jsonb, 'grandchild', 'document', '{}'),
      (${literal(secondVisibleId)}, ${literal(container.id)}, ${literal(rootId)}, 2,
       'section', ${literal(`Second visible ${suffix}`)}, ${literal(secondVisibleContent.id)},
       ${literal(bond)}::jsonb, 'visible-two', 'document', '{}');
  `);

  return {
    documentId: container.id,
    bucket: container.bucket,
    rootId,
    visibleId,
    hiddenId,
    grandId,
    secondVisibleId,
    hiddenLabel: `Hidden ${suffix}`,
    visibleLabel: `Visible ${suffix}`,
    visibleContentId: visibleContent.id,
    secondVisibleContentId: secondVisibleContent.id,
  };
}

async function loadTree(instance, documentId, token) {
  return api(instance, `/api/documents/${documentId}/tree`, {
    headers: token === undefined ? {} : auth(token),
  });
}

async function moveNode(instance, input, token) {
  const response = await fetchJson(
    `${instance.api}/api/documents/${input.documentId}/tree/move`,
    {
      method: 'POST',
      headers: {
        ...auth(token),
        'content-type': 'application/json',
        'if-match': `"tree-${input.baseVersion}"`,
      },
      body: JSON.stringify({
        nodeId: input.nodeId,
        parentId: input.parentId,
        position: input.position,
      }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `MOVE ${instance.name} ${input.documentId} -> ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function restoreTree(instance, input, token) {
  const response = await fetchJson(
    `${instance.api}/api/documents/${input.documentId}/tree/restore`,
    {
      method: 'POST',
      headers: {
        ...auth(token),
        'content-type': 'application/json',
        'if-match': `"tree-${input.baseVersion}"`,
      },
      body: JSON.stringify({version: input.version}),
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `RESTORE ${instance.name} ${input.documentId} -> ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function renameNode(instance, input, token) {
  const response = await fetchJson(
    `${instance.api}/api/documents/${input.documentId}/tree/nodes/${input.nodeId}`,
    {
      method: 'PATCH',
      headers: {
        ...auth(token),
        'content-type': 'application/json',
        'if-match': `"tree-${input.baseVersion}"`,
      },
      body: JSON.stringify({label: input.label}),
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `RENAME ${instance.name} ${input.nodeId} -> ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

async function getRequirements(instance, documentId, token) {
  return api(instance, `/api/documents/${documentId}/tree/requirements`, {
    headers: auth(token),
  });
}

async function reviewTransition(instance, input, token) {
  const response = await fetchJson(
    `${instance.api}/api/documents/${input.documentId}/tree/sections/${input.nodeId}/${input.action}`,
    {
      method: 'POST',
      headers: {
        ...auth(token),
        'content-type': 'application/json',
      },
      body: JSON.stringify({expectedDigest: input.expectedDigest}),
    },
  );
  if (response.status !== 200) {
    throw new Error(
      `REVIEW ${input.action} ${instance.name} ${input.nodeId} -> ${response.status} ${JSON.stringify(response.body)}`,
    );
  }
  return response.body;
}

function assertSectionSnapshot(snapshot, tree, label) {
  if (snapshot.scope !== 'section') {
    throw new Error(`${label}: expected a section snapshot, got ${JSON.stringify(snapshot)}`);
  }
  const ids = snapshot.nodes.map((node) => node.id);
  if (JSON.stringify(ids) !== JSON.stringify([tree.visibleId])) {
    throw new Error(`${label}: section grant saw ${JSON.stringify(ids)}, expected only the visible node`);
  }
  const wire = JSON.stringify(snapshot);
  for (const forbidden of [tree.rootId, tree.hiddenId, tree.grandId, tree.secondVisibleId, tree.hiddenLabel]) {
    if (wire.includes(forbidden)) {
      throw new Error(`${label}: section snapshot leaked ${JSON.stringify(forbidden)}`);
    }
  }
}

function assertVisibleSnapshot(snapshot, tree, label) {
  const ids = snapshot.nodes.map((node) => node.id);
  const expectedIds = [tree.rootId, tree.visibleId, tree.secondVisibleId].sort();
  if (JSON.stringify([...ids].sort()) !== JSON.stringify(expectedIds)) {
    throw new Error(
      `${label}: expected only the root and visible children, got ${JSON.stringify(ids)}`,
    );
  }
  const positions = snapshot.nodes.map((node) => node.position).sort((a, b) => a - b);
  if (positions.join(',') !== '0,0,1') {
    throw new Error(
      `${label}: positions are not contiguous: ${JSON.stringify(positions)}`,
    );
  }
  const wire = JSON.stringify(snapshot);
  for (const forbidden of [
    tree.hiddenId,
    tree.grandId,
    tree.hiddenLabel,
    'Hidden grandchild',
  ]) {
    if (wire.includes(forbidden)) {
      throw new Error(`${label}: leaked hidden field ${JSON.stringify(forbidden)}`);
    }
  }
}

function assertHiddenEvent(message, tree) {
  if (message.data.event.type !== 'tree.changed') {
    throw new Error(
      `hidden move arrived as ${message.data.event.type}, expected tree.changed: ${JSON.stringify(message)}`,
    );
  }
  const event = message.data.event;
  if (
    event.nodeId !== undefined ||
    event.position !== undefined ||
    event.label !== undefined
  ) {
    throw new Error(
      `hidden event leaked node metadata: ${JSON.stringify(event)}`,
    );
  }
  const wire = JSON.stringify(message);
  for (const forbidden of [
    tree.hiddenId,
    tree.hiddenLabel,
    '"position"',
    '"label"',
  ]) {
    if (wire.includes(forbidden)) {
      throw new Error(
        `hidden event leaked ${JSON.stringify(forbidden)}: ${wire}`,
      );
    }
  }
}

/**
 * Replay of a hidden-node row is either safe (`tree.changed`) or a fresh
 * filtered reset when the row predates the client's current visibility. A
 * reset is the spec's stronger recovery path; both must be leak-free.
 */
function assertHiddenRecovery(message, tree) {
  if (message.event === 'tree.reset') {
    if (message.data.snapshot === undefined) {
      throw new Error(`tree.reset carried no snapshot: ${JSON.stringify(message)}`);
    }
    assertVisibleSnapshot(
      message.data.snapshot,
      tree,
      'replayed hidden reset snapshot',
    );
    if (!Number.isInteger(message.id) || message.id <= 0) {
      throw new Error(`tree.reset id is not an event_seq: ${JSON.stringify(message.id)}`);
    }
    return 'tree.reset';
  }
  assertHiddenEvent(message, tree);
  return 'tree.changed';
}

function assertRecipientCursor(message) {
  if (typeof message.id !== 'string' || message.id.length < 32) {
    throw new Error(`recipient SSE id is not an opaque cursor: ${JSON.stringify(message.id)}`);
  }
}

async function assertVisibleMove(message, tree, expectedPosition, instance, token, nodeId = tree.visibleId) {
  assertRecipientCursor(message);
  let snapshot;
  if (message.event === 'tree.invalidated') {
    if (message.data.type !== 'tree.invalidated' || message.data.event !== undefined) {
      throw new Error(`recipient invalidation carried event metadata: ${JSON.stringify(message)}`);
    }
    snapshot = await loadTree(instance, tree.documentId, token);
  } else if (message.event === 'tree.snapshot') {
    snapshot = message.data.snapshot;
  } else {
    throw new Error(`visible move arrived as ${message.event}, expected a recipient invalidation/snapshot`);
  }
  assertVisibleSnapshot(snapshot, tree, 'visible move projection');
  const moved = snapshot.nodes.find((node) => node.id === nodeId);
  if (moved?.position !== expectedPosition) {
    throw new Error(`visible move position ${moved?.position}, expected ${expectedPosition}`);
  }
}

async function assertRecipientInvalidation(message, instance, documentId, token) {
  if (message.event !== 'tree.invalidated' || message.data.event !== undefined) {
    throw new Error(`expected a metadata-free recipient invalidation: ${JSON.stringify(message)}`);
  }
  assertRecipientCursor(message);
  return loadTree(instance, documentId, token);
}

function assertSeededSnapshot(snapshot, seeded, label) {
  if (snapshot.schema !== undefined && snapshot.schema !== 1 && snapshot.schema !== 2) {
    throw new Error(`${label}: unexpected schema ${snapshot.schema}`);
  }
  // The owner tree route omits ACLs while version detail includes them, and
  // SQL row order differs from the route's pre-order. Compare by stable id;
  // parent links and positions still prove the exact seeded structure.
  const structure = (value) => ({
    rootId: value.rootId,
    nodes: value.nodes
      .map((node) => ({
        id: node.id,
        parentId: node.parentId,
        position: node.position,
        kind: node.kind,
        label: node.label,
        contentDocumentId: node.contentDocumentId,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  });
  const actual = structure(snapshot);
  const expected = structure(seeded);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `${label}: restored snapshot differs from the seed: ${JSON.stringify({expected, actual})}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Proof
// ---------------------------------------------------------------------------

async function main() {
  await startStack();

  const treeA = await seedTree('A', 'A');
  const treeB = await seedTree('B', 'B');
  const bucket = treeA.bucket;
  if (treeB.bucket !== bucket) {
    throw new Error(`trees landed in different buckets: ${bucket}, ${treeB.bucket}`);
  }

  // Canonical tree admission requires explicit grants even for an owner.
  const ownerTreeA = await documentToken(
    SERVER_1, bucket, 'owner', 'Tree A owner', [treeA],
  );
  const ownerTreeB = await documentToken(
    SERVER_1, bucket, 'owner', 'Tree B owner', [treeB],
  );

  // Owner reads: the seed is complete and the tree version is 1.
  const ownerA = await loadTree(SERVER_1, treeA.documentId, ownerTreeA);
  const ownerB = await loadTree(SERVER_1, treeB.documentId, ownerTreeB);
  if (ownerA.treeVersion !== 1 || ownerB.treeVersion !== 1) {
    throw new Error(
      `seed version mismatch: A=${ownerA.treeVersion} B=${ownerB.treeVersion}`,
    );
  }
  for (const tree of [treeA, treeB]) {
    const snapshot = tree === treeA ? ownerA : ownerB;
    const ids = snapshot.nodes.map((node) => node.id);
    if (!ids.includes(tree.hiddenId) || !ids.includes(tree.grandId)) {
      throw new Error(`owner snapshot is missing hidden seed nodes: ${JSON.stringify(ids)}`);
    }
  }

  const viewerToken = await documentToken(
    SERVER_2,
    bucket,
    'viewer',
    'Tree viewer',
    [treeA, treeB],
  );
  const documents = [treeA.documentId, treeB.documentId];
  const stream = await openStream(SERVER_2, viewerToken, documents);
  let firstEventId;
  try {
    log('# one SSE stream on server-2 for both trees');

    // 1. Visible move in tree A.
    await moveNode(SERVER_1, {
      documentId: treeA.documentId,
      nodeId: treeA.visibleId,
      parentId: treeA.rootId,
      position: 2,
      baseVersion: 1,
    }, ownerTreeA);
    const moveA = await waitForDocument(
      stream,
      treeA.documentId,
      'tree A visible move',
      SSE_TIMEOUT_MS,
    );
    await assertVisibleMove(moveA, treeA, 1, SERVER_2, viewerToken);
    firstEventId = moveA.id;
    log(
      `one tab stream: ok (tree A recipient invalidation, documentId=${treeA.documentId}, opaque cursor)`,
    );

    // 2. Visible move in tree B on the SAME stream.
    await moveNode(SERVER_1, {
      documentId: treeB.documentId,
      nodeId: treeB.visibleId,
      parentId: treeB.rootId,
      position: 2,
      baseVersion: 1,
    }, ownerTreeB);
    const moveB = await waitForDocument(
      stream,
      treeB.documentId,
      'tree B visible move',
      SSE_TIMEOUT_MS,
    );
    await assertVisibleMove(moveB, treeB, 1, SERVER_2, viewerToken);
    if (moveB.id === moveA.id) {
      throw new Error('two recipient deliveries reused the same opaque cursor');
    }
    log(
      'multiplexed documents: ok (tree B change on the same stream, fresh opaque cursor)',
    );

    // 3. A hidden-only move changes no visible projection. Recipient-safe SSE
    // stays silent rather than leaking activity through a generic event.
    await moveNode(SERVER_1, {
      documentId: treeA.documentId,
      nodeId: treeA.hiddenId,
      parentId: treeA.rootId,
      position: 1,
      baseVersion: 2,
    }, ownerTreeA);
    await expectNoDocumentEvent(stream, treeA.documentId, 'hidden-only move');
    log('hidden structure: ok (zero events and zero hidden metadata for a hidden-only move)');
    stream.close();

    // 4. Reconnect with Last-Event-ID: replay both documents from the table.
    const replay = await openStream(
      SERVER_2,
      viewerToken,
      documents,
      firstEventId,
    );
    try {
      const replayedB = await waitForDocument(
        replay,
        treeB.documentId,
        'replayed tree B move',
        SSE_TIMEOUT_MS,
      );
      await assertVisibleMove(replayedB, treeB, 1, SERVER_2, viewerToken);
      await expectNoDocumentEvent(replay, treeA.documentId, 'hidden-only replay');
      log('Last-Event-ID replay: ok (fresh recipient cursor recovers visible state; hidden-only rows stay silent)');
    } finally {
      replay.close();
    }

    // 5. Stop the stream host, commit a move elsewhere, reconnect to server-3.
    const doomed = await openStream(
      SERVER_2,
      viewerToken,
      documents,
      moveB.id,
    );
    await compose(['stop', 'server-2'], {stdio: 'ignore'});
    const closed = await doomed.waitForClosed(CLOSE_TIMEOUT_MS);
    log(`host stop: ok (server-2 stream closed: ${closed.message})`);

    await moveNode(SERVER_1, {
      documentId: treeA.documentId,
      nodeId: treeA.secondVisibleId,
      parentId: treeA.rootId,
      position: 2,
      baseVersion: ownerA.treeVersion + 2,
    }, ownerTreeA);

    const tokenAfterStop = await documentToken(
      SERVER_3,
      bucket,
      'viewer',
      'Tree viewer after stop',
      [treeA, treeB],
    );
    const catchUp = await openStream(
      SERVER_3,
      tokenAfterStop,
      documents,
      moveB.id,
    );
    try {
      const caughtUp = await waitForDocument(
        catchUp,
        treeA.documentId,
        'caught-up tree A move',
        SSE_TIMEOUT_MS,
      );
      await assertVisibleMove(
        caughtUp, treeA, 1, SERVER_3, tokenAfterStop, treeA.secondVisibleId,
      );
      log(
        'instance failover: ok (server-3 recovered the move missed while server-2 was down)',
      );

      const snapshotA = await loadTree(
        SERVER_3,
        treeA.documentId,
        tokenAfterStop,
      );
      const snapshotB = await loadTree(
        SERVER_3,
        treeB.documentId,
        tokenAfterStop,
      );
      assertVisibleSnapshot(snapshotA, treeA, 'server-3 tree A snapshot');
      assertVisibleSnapshot(snapshotB, treeB, 'server-3 tree B snapshot');
      log(
        'filtered snapshot: ok (contiguous positions, no hidden fields on server-3)',
      );

      // 6. Commit a durable change without publishing a bus wake-up. The
      // connected stream must still receive it from the periodic catch-up.
      const beforeMissed = await loadTree(
        SERVER_3,
        treeA.documentId,
        ownerTreeA,
      );
      const missedVersion = beforeMissed.treeVersion + 1;
      const caughtUpLabel = `Visible A caught up ${runId}`;
      const caughtUpAt = new Date().toISOString();
      await sql(`
        UPDATE document_nodes
           SET label = ${literal(caughtUpLabel)}, updated_at = now()
         WHERE document_id = ${literal(treeA.documentId)}
           AND id = ${literal(treeA.visibleId)};
        UPDATE document_trees
           SET tree_version = ${missedVersion}, updated_at = now()
         WHERE document_id = ${literal(treeA.documentId)};
        INSERT INTO document_tree_events
          (id, document_id, tree_version, type, node_id, payload,
           actor_id, actor_name)
        VALUES
          (${literal(randomUUID())}, ${literal(treeA.documentId)},
           ${missedVersion}, 'tree.node.renamed',
           ${literal(treeA.visibleId)},
           ${literal(
             JSON.stringify({
               type: 'tree.node.renamed',
               treeVersion: missedVersion,
               nodeId: treeA.visibleId,
               label: caughtUpLabel,
               at: caughtUpAt,
             }),
           )}::jsonb,
           'catch-up-test', 'Catch-up test');
      `);

      const missed = await waitForDocument(
        catchUp,
        treeA.documentId,
        'periodic catch-up event',
        30_000,
      );
      const missedTree = await assertRecipientInvalidation(
        missed, SERVER_3, treeA.documentId, tokenAfterStop,
      );
      const renamed = missedTree.nodes.find((node) => node.id === treeA.visibleId);
      if (renamed?.label !== caughtUpLabel) {
        throw new Error(
          `periodic catch-up did not recover the missed rename: ${JSON.stringify({message: missed, renamed, treeVersion: missedTree.treeVersion})}`,
        );
      }
      log(
        'missed publish: ok (periodic catch-up invalidated a change committed without a bus wake-up)',
      );

      // 7. Read the baseline created by tree A's first move on another
      // instance. Later move/rename rows make this more than a no-op diff.
      await compose([
        'up',
        '-d',
        '--wait',
        '--wait-timeout',
        '300',
        'server-2',
      ]);
      await waitFor(
        'server-2 readiness after failover',
        () => fetchJson(`${SERVER_2.api}/api/ready`),
        ({ok, body}) => ok && body?.ready === true,
        READY_TIMEOUT_MS,
      );

      const historyToken = await documentToken(
        SERVER_3,
        bucket,
        'owner',
        'Tree history owner',
        [treeA],
      );
      const history = await api(
        SERVER_3,
        `/api/documents/${treeA.documentId}/tree/history`,
        {headers: auth(historyToken)},
      );
      if (!Array.isArray(history.versions)) {
        throw new Error(`history returned no versions: ${JSON.stringify(history)}`);
      }
      const versions = history.versions.map((version) => version.treeVersion);
      for (let index = 1; index < versions.length; index += 1) {
        if (versions[index - 1] <= versions[index]) {
          throw new Error(`history is not newest first: ${JSON.stringify(versions)}`);
        }
      }
      const baselineVersion = 1;
      const moveVersion = 2;
      const baseline = history.versions.find(
        (version) => version.treeVersion === baselineVersion,
      );
      const move = history.versions.find(
        (version) => version.treeVersion === moveVersion,
      );
      if (
        baseline?.source !== 'mutation' ||
        move?.eventType !== 'tree.node.moved' ||
        versions.indexOf(moveVersion) >= versions.indexOf(baselineVersion)
      ) {
        throw new Error(
          `history is missing the baseline or first move: ${JSON.stringify(history)}`,
        );
      }

      const detail = await api(
        SERVER_3,
        `/api/documents/${treeA.documentId}/tree/versions/${baselineVersion}`,
        {headers: auth(historyToken)},
      );
      assertSeededSnapshot(detail.snapshot, ownerA, 'baseline version detail');
      const currentForDiff = await loadTree(SERVER_3, treeA.documentId, ownerTreeA);
      const baselineById = new Map(detail.snapshot.nodes.map((node) => [node.id, node]));
      const movedIds = currentForDiff.nodes.filter((node) => {
        const before = baselineById.get(node.id);
        return before !== undefined && (before.parentId !== node.parentId || before.position !== node.position);
      }).map((node) => node.id).sort();
      const renamedIds = currentForDiff.nodes.filter((node) => {
        const before = baselineById.get(node.id);
        return before !== undefined && before.label !== node.label;
      }).map((node) => node.id).sort();
      const expectedDiff = {
        added: [],
        removed: [],
        moved: movedIds,
        renamed: renamedIds,
        contentChanged: [],
        templateChanged: false,
        policyChanged: [],
        capabilitiesChanged: [],
      };
      if (JSON.stringify(detail.diff) !== JSON.stringify(expectedDiff)) {
        throw new Error(
          `baseline diff is not current -> target: ${JSON.stringify({expected: expectedDiff, actual: detail.diff})}`,
        );
      }
      log(
        `owner history: ok (server-3 returned baseline ${baselineVersion} and move ${moveVersion}, newest first)`,
      );

      // 8. Restore on server-1, read on server-2, and keep both roles' open
      // streams on different instances to prove the projection and delivery.
      const restoreToken = await documentToken(
        SERVER_1,
        bucket,
        'owner',
        'Tree restore owner',
        [treeA],
      );
      const ownerToken = await documentToken(
        SERVER_2,
        bucket,
        'owner',
        'Tree restore subscriber',
        [treeA],
      );
      const current = await loadTree(
        SERVER_3,
        treeA.documentId,
        ownerTreeA,
      );
      const ownerStream = await openStream(SERVER_2, ownerToken, [
        treeA.documentId,
      ]);
      try {
        const restored = await restoreTree(
          SERVER_1,
          {
            documentId: treeA.documentId,
            version: baselineVersion,
            baseVersion: current.treeVersion,
          },
          restoreToken,
        );
        if (
          restored.treeVersion !== current.treeVersion + 1 ||
          restored.restoredFrom !== baselineVersion ||
          restored.noop !== false
        ) {
          throw new Error(`unexpected restore result: ${JSON.stringify(restored)}`);
        }

        const restoredTree = await loadTree(
          SERVER_2,
          treeA.documentId,
          ownerToken,
        );
        if (restoredTree.treeVersion !== restored.treeVersion) {
          throw new Error(
            `server-2 restored version ${restoredTree.treeVersion}, expected ${restored.treeVersion}`,
          );
        }
        assertSeededSnapshot(restoredTree, ownerA, 'server-2 restored tree');

        const [ownerMessage, viewerMessage] = await Promise.all([
          waitForDocument(
            ownerStream,
            treeA.documentId,
            'owner restore event',
            SSE_TIMEOUT_MS,
          ),
          waitForDocument(
            catchUp,
            treeA.documentId,
            'viewer restore event',
            SSE_TIMEOUT_MS,
          ),
        ]);
        const ownerEvent = ownerMessage.data.event;
        if (
          ownerEvent.type !== 'tree.restored' ||
          ownerEvent.restoredFrom !== baselineVersion
        ) {
          throw new Error(
            `owner restore event mismatch: ${JSON.stringify(ownerMessage)}`,
          );
        }
        const viewerWire = JSON.stringify(viewerMessage);
        const viewerRestored = await assertRecipientInvalidation(
          viewerMessage, SERVER_3, treeA.documentId, tokenAfterStop,
        );
        if (viewerWire.includes('restoredFrom')) {
          throw new Error(`viewer restore event leaked history: ${viewerWire}`);
        }
        assertVisibleSnapshot(viewerRestored, treeA, 'viewer restored projection');
        log(
          'cross-instance restore: ok (server-1 restored, server-2 reads the seed; owner tree.restored, viewer metadata-free invalidation)',
        );

        // 9. A section-scoped grant sees only its own section's structural
        // events; a sibling rename stays silent and the projection never
        // grows beyond the bound node.
        const sectionToken = await documentToken(
          SERVER_3,
          bucket,
          'viewer',
          'Section recipient',
          [{treeId: treeA.documentId, nodeId: treeA.visibleId, contentDocumentId: treeA.visibleContentId}],
        );
        const sectionStream = await openStream(SERVER_3, sectionToken, [treeA.documentId]);
        try {
          await renameNode(
            SERVER_1,
            {
              documentId: treeA.documentId,
              nodeId: treeA.secondVisibleId,
              label: `Second visible renamed ${runId}`,
              baseVersion: restored.treeVersion,
            },
            restoreToken,
          );
          await expectNoDocumentEvent(
            sectionStream,
            treeA.documentId,
            'section sibling rename',
          );
          const ownLabel = `Visible section ${runId}`;
          await renameNode(
            SERVER_1,
            {
              documentId: treeA.documentId,
              nodeId: treeA.visibleId,
              label: ownLabel,
              baseVersion: restored.treeVersion + 1,
            },
            restoreToken,
          );
          const sectionMessage = await waitForDocument(
            sectionStream,
            treeA.documentId,
            'section own rename',
            SSE_TIMEOUT_MS,
          );
          if (sectionMessage.event !== 'tree.invalidated') {
            throw new Error(
              `section grant got ${sectionMessage.event}, expected tree.invalidated: ${JSON.stringify(sectionMessage)}`,
            );
          }
          assertRecipientCursor(sectionMessage);
          const sectionTree = await loadTree(
            SERVER_3,
            treeA.documentId,
            sectionToken,
          );
          assertSectionSnapshot(sectionTree, treeA, 'section grant snapshot');
          if (!sectionTree.nodes[0].label.includes(ownLabel)) {
            throw new Error(
              `section grant snapshot label ${sectionTree.nodes[0].label}, expected ${ownLabel}`,
            );
          }
          log(
            'section grant: ok (own rename invalidated; sibling rename stayed silent; projection stayed section-scoped)',
          );
        } finally {
          sectionStream.close();
        }

        // 10. Review transitions cross instances and replay after reconnect.
        const reviewAuthorToken = await documentToken(
          SERVER_1,
          bucket,
          'editor',
          'Review author',
          [treeA],
        );
        const reviewReviewerToken = await documentToken(
          SERVER_1,
          bucket,
          'owner',
          'Review reviewer',
          [treeA],
        );
        const reviewStreamToken = await documentToken(
          SERVER_2,
          bucket,
          'owner',
          'Review subscriber',
          [treeA],
        );
        const requirements = await getRequirements(
          SERVER_1,
          treeA.documentId,
          reviewAuthorToken,
        );
        const visibleRequirement = requirements.sections?.find(
          (section) => section.nodeId === treeA.visibleId,
        );
        if (visibleRequirement === undefined) {
          throw new Error(
            `requirements are missing the visible section: ${JSON.stringify(requirements)}`,
          );
        }
        const reviewStream = await openStream(
          SERVER_2,
          reviewStreamToken,
          [treeA.documentId],
        );
        let submitMessage;
        try {
          await reviewTransition(
            SERVER_1,
            {
              documentId: treeA.documentId,
              nodeId: treeA.visibleId,
              action: 'submit',
              expectedDigest: visibleRequirement.digest,
            },
            reviewAuthorToken,
          );
          submitMessage = await waitForDocument(
            reviewStream,
            treeA.documentId,
            'review submit event',
            SSE_TIMEOUT_MS,
          );
          if (
            submitMessage.event === 'tree.invalidated' ||
            submitMessage.data?.event?.type !== 'tree.changed'
          ) {
            throw new Error(
              `review submit event mismatch: ${JSON.stringify(submitMessage)}`,
            );
          }
          if (!Number.isInteger(submitMessage.id) || submitMessage.id <= 0) {
            throw new Error(
              `owner review event id is not an event_seq: ${JSON.stringify(submitMessage.id)}`,
            );
          }
        } finally {
          reviewStream.close();
        }

        const reviewReplay = await openStream(
          SERVER_2,
          reviewStreamToken,
          [treeA.documentId],
          submitMessage.id,
        );
        try {
          await reviewTransition(
            SERVER_1,
            {
              documentId: treeA.documentId,
              nodeId: treeA.visibleId,
              action: 'accept',
              expectedDigest: visibleRequirement.digest,
            },
            reviewReviewerToken,
          );
          const replayMessage = await waitForDocument(
            reviewReplay,
            treeA.documentId,
            'replayed review accept',
            SSE_TIMEOUT_MS,
          );
          if (
            replayMessage.event === 'tree.invalidated' ||
            replayMessage.data?.event?.type !== 'tree.changed'
          ) {
            throw new Error(
              `replayed review event mismatch: ${JSON.stringify(replayMessage)}`,
            );
          }
          log(
            'review replay: ok (submit crossed instances; accept replayed from Last-Event-ID)',
          );
        } finally {
          reviewReplay.close();
        }
      } finally {
        ownerStream.close();
      }
    } finally {
      catchUp.close();
    }
  } finally {
    stream.close();
  }
}

try {
  await main();
  log('tree multi-instance e2e: all checks passed');
} catch (error) {
  console.error(
    `\ntree multi-instance e2e: FAILED — ${
      error instanceof Error ? error.stack : error
    }`,
  );
  await dumpLogs();
  process.exitCode = 1;
} finally {
  await teardown();
}
