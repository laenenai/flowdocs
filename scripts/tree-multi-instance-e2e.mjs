#!/usr/bin/env node
/**
 * Document-tree multi-instance SSE proof.
 *
 * Brings up the existing three-instance FlowDoc stack (Postgres + Redis +
 * server-1/2/3, AUTH_MODE=dev), seeds two trees directly into Postgres, then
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
 * Dev tokens are signed per instance, so a token is always requested from the
 * instance that will verify it. The SSE reader is a small fetch/SSE parser:
 * comments (`: ready`) are used as the subscription barrier.
 */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import process from 'node:process';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

const COMPOSE_PROJECT = 'flowdoc-tree-e2e';
const COMPOSE_FILE = 'docker-compose.multi.yml';
const COMPOSE = ['compose', '-p', COMPOSE_PROJECT, '-f', COMPOSE_FILE];

const INSTANCES = [
  {name: 'server-1', api: 'http://127.0.0.1:3001'},
  {name: 'server-2', api: 'http://127.0.0.1:3002'},
  {name: 'server-3', api: 'http://127.0.0.1:3003'},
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

async function devToken(instance, bucket, role, name) {
  const body = await api(instance, '/api/dev/token', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({bucket, prefix: '', role, name}),
  });
  return body.token;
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
      id = Number(value);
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
      try {
        await this.next(timeoutMs);
      } catch (error) {
        return error;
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
    if (message.data?.documentId === documentId) {
      return message;
    }
  }
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

async function createDocument(title) {
  const document = await api(SERVER_1, '/api/documents', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({title}),
  });
  if (typeof document?.id !== 'string') {
    throw new Error(`Create returned no id: ${JSON.stringify(document)}`);
  }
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

  const rootId = randomUUID();
  const visibleId = randomUUID();
  const hiddenId = randomUUID();
  const grandId = randomUUID();
  const ownerAcl = JSON.stringify({
    viewer: ['read'],
    editor: ['read', 'edit'],
    owner: ['read', 'edit', 'manage_tree'],
  });
  const hiddenAcl = JSON.stringify({
    viewer: [],
    editor: [],
    owner: ['read', 'edit', 'manage_tree'],
  });

  await sql(`
    INSERT INTO document_trees (document_id) VALUES (${literal(container.id)});
    INSERT INTO document_nodes
      (id, document_id, parent_id, position, kind, label,
       content_document_id, acl)
    VALUES
      (${literal(rootId)}, ${literal(container.id)}, NULL, 0, 'section',
       ${literal(`Agreement ${suffix}`)}, ${literal(rootContent.id)},
       ${literal(ownerAcl)}::jsonb),
      (${literal(visibleId)}, ${literal(container.id)}, ${literal(rootId)}, 0,
       'section', ${literal(`Visible ${suffix}`)}, ${literal(visibleContent.id)},
       ${literal(ownerAcl)}::jsonb),
      (${literal(hiddenId)}, ${literal(container.id)}, ${literal(rootId)}, 1,
       'section', ${literal(`Hidden ${suffix}`)}, ${literal(hiddenContent.id)},
       ${literal(hiddenAcl)}::jsonb),
      (${literal(grandId)}, ${literal(container.id)}, ${literal(hiddenId)}, 0,
       'section', ${literal(`Hidden grandchild ${suffix}`)},
       ${literal(grandContent.id)}, ${literal(hiddenAcl)}::jsonb);
  `);

  return {
    documentId: container.id,
    bucket: container.bucket,
    rootId,
    visibleId,
    hiddenId,
    grandId,
    hiddenLabel: `Hidden ${suffix}`,
    visibleLabel: `Visible ${suffix}`,
  };
}

async function loadTree(instance, documentId, token) {
  return api(instance, `/api/documents/${documentId}/tree`, {
    headers: token === undefined ? {} : auth(token),
  });
}

async function moveNode(instance, input) {
  const response = await fetchJson(
    `${instance.api}/api/documents/${input.documentId}/tree/move`,
    {
      method: 'POST',
      headers: {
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

function assertVisibleSnapshot(snapshot, tree, label) {
  const ids = snapshot.nodes.map((node) => node.id);
  if (
    ids.length !== 2 ||
    ids[0] !== tree.rootId ||
    ids[1] !== tree.visibleId
  ) {
    throw new Error(
      `${label}: expected only the root and visible child, got ${JSON.stringify(ids)}`,
    );
  }
  const positions = snapshot.nodes.map((node) => node.position);
  if (positions.join(',') !== '0,0') {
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

function assertVisibleMove(message, tree, expectedPosition) {
  const event = message.data.event;
  if (event.type !== 'tree.node.moved') {
    throw new Error(
      `visible move arrived as ${event.type}, expected tree.node.moved: ${JSON.stringify(message)}`,
    );
  }
  if (event.nodeId !== tree.visibleId) {
    throw new Error(
      `visible move named ${event.nodeId}, expected ${tree.visibleId}`,
    );
  }
  if (event.position !== expectedPosition) {
    throw new Error(
      `visible move position ${event.position}, expected ${expectedPosition}`,
    );
  }
  if (!Number.isInteger(message.id) || message.id <= 0) {
    throw new Error(`SSE id is not an event_seq: ${JSON.stringify(message.id)}`);
  }
}

function assertSeededSnapshot(snapshot, seeded, label) {
  if (snapshot.schema !== undefined && snapshot.schema !== 1) {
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

  // Owner reads: the seed is complete and the tree version is 1.
  const ownerA = await loadTree(SERVER_1, treeA.documentId);
  const ownerB = await loadTree(SERVER_1, treeB.documentId);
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

  const viewerToken = await devToken(
    SERVER_2,
    bucket,
    'viewer',
    'Tree viewer',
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
      position: 1,
      baseVersion: 1,
    });
    const moveA = await waitForDocument(
      stream,
      treeA.documentId,
      'tree A visible move',
      SSE_TIMEOUT_MS,
    );
    assertVisibleMove(moveA, treeA, 0);
    firstEventId = moveA.id;
    log(
      `one tab stream: ok (tree A move, documentId=${treeA.documentId}, event_seq=${moveA.id})`,
    );

    // 2. Visible move in tree B on the SAME stream.
    await moveNode(SERVER_1, {
      documentId: treeB.documentId,
      nodeId: treeB.visibleId,
      parentId: treeB.rootId,
      position: 1,
      baseVersion: 1,
    });
    const moveB = await waitForDocument(
      stream,
      treeB.documentId,
      'tree B visible move',
      SSE_TIMEOUT_MS,
    );
    assertVisibleMove(moveB, treeB, 0);
    if (moveB.id <= moveA.id) {
      throw new Error(`event_seq did not advance: ${moveA.id} -> ${moveB.id}`);
    }
    log(
      `multiplexed documents: ok (tree B move on the same stream, event_seq=${moveB.id})`,
    );

    // 3. Hidden move in tree A: only tree.changed, no hidden metadata.
    await moveNode(SERVER_1, {
      documentId: treeA.documentId,
      nodeId: treeA.hiddenId,
      parentId: treeA.rootId,
      position: 1,
      baseVersion: 2,
    });
    const hiddenMessage = await waitForDocument(
      stream,
      treeA.documentId,
      'tree A hidden move',
      SSE_TIMEOUT_MS,
    );
    assertHiddenEvent(hiddenMessage, treeA);
    log(
      `hidden structure: ok (tree.changed only, event_seq=${hiddenMessage.id})`,
    );
    stream.close();

    // 4. Reconnect with Last-Event-ID: replay both documents from the table.
    const replayToken = await devToken(
      SERVER_2,
      bucket,
      'viewer',
      'Tree viewer',
    );
    const replay = await openStream(
      SERVER_2,
      replayToken,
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
      assertVisibleMove(replayedB, treeB, 0);
      const replayedHidden = await waitForDocument(
        replay,
        treeA.documentId,
        'replayed hidden move',
        SSE_TIMEOUT_MS,
      );
      const hiddenRecovery = assertHiddenRecovery(replayedHidden, treeA);
      if (replayedB.id !== moveB.id || replayedHidden.id !== hiddenMessage.id) {
        throw new Error(
          `replay ids differ: ${replayedB.id}/${replayedHidden.id} vs ${moveB.id}/${hiddenMessage.id}`,
        );
      }
      log(
        `Last-Event-ID replay: ok (both documents replayed from event_seq ${firstEventId}; hidden recovery via ${hiddenRecovery})`,
      );
    } finally {
      replay.close();
    }

    // 5. Stop the stream host, commit a move elsewhere, reconnect to server-3.
    const doomed = await openStream(
      SERVER_2,
      replayToken,
      documents,
      hiddenMessage.id,
    );
    await compose(['stop', 'server-2'], {stdio: 'ignore'});
    const closed = await doomed.waitForClosed(CLOSE_TIMEOUT_MS);
    log(`host stop: ok (server-2 stream closed: ${closed.message})`);

    await moveNode(SERVER_1, {
      documentId: treeA.documentId,
      nodeId: treeA.visibleId,
      parentId: treeA.rootId,
      position: 1,
      baseVersion: ownerA.treeVersion + 2,
    });

    const tokenAfterStop = await devToken(
      SERVER_3,
      bucket,
      'viewer',
      'Tree viewer after stop',
    );
    const catchUp = await openStream(
      SERVER_3,
      tokenAfterStop,
      documents,
      hiddenMessage.id,
    );
    try {
      const caughtUp = await waitForDocument(
        catchUp,
        treeA.documentId,
        'caught-up tree A move',
        SSE_TIMEOUT_MS,
      );
      if (caughtUp.data.event.type !== 'tree.node.moved') {
        throw new Error(
          `catch-up delivered ${caughtUp.data.event.type}, expected the missed move: ${JSON.stringify(caughtUp)}`,
        );
      }
      if (caughtUp.data.event.nodeId !== treeA.visibleId) {
        throw new Error(
          `catch-up named ${caughtUp.data.event.nodeId}, expected ${treeA.visibleId}`,
        );
      }
      log(
        `instance failover: ok (server-3 replayed the move missed while server-2 was down)`,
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
        tokenAfterStop,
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
      if (
        missed.data.event.type !== 'tree.node.renamed' ||
        missed.data.event.label !== caughtUpLabel
      ) {
        throw new Error(
          `periodic catch-up did not deliver the missed rename: ${JSON.stringify(missed)}`,
        );
      }
      log(
        'missed publish: ok (periodic catch-up delivered a change committed without a bus wake-up)',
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

      const historyToken = await devToken(
        SERVER_3,
        bucket,
        'owner',
        'Tree history owner',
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
        baseline?.source !== 'backfill' ||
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
      const expectedDiff = {
        added: [],
        removed: [],
        moved: [treeA.visibleId, treeA.hiddenId].sort(),
        renamed: [treeA.visibleId],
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
      const restoreToken = await devToken(
        SERVER_1,
        bucket,
        'owner',
        'Tree restore owner',
      );
      const ownerToken = await devToken(
        SERVER_2,
        bucket,
        'owner',
        'Tree restore subscriber',
      );
      const current = await loadTree(
        SERVER_3,
        treeA.documentId,
        historyToken,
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
        if (
          viewerMessage.data.event.type !== 'tree.changed' ||
          viewerWire.includes('restoredFrom')
        ) {
          throw new Error(
            `viewer restore event leaked history or had the wrong type: ${viewerWire}`,
          );
        }
        log(
          'cross-instance restore: ok (server-1 restored, server-2 reads the seed; owner tree.restored, viewer leak-free tree.changed)',
        );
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
