import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import {randomUUID} from 'node:crypto';
import type {AddressInfo} from 'node:net';
import express, {type NextFunction, type Request, type Response} from 'express';
import {afterAll, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({requireDocumentAccess: vi.fn()}));

import {requireDocumentAccess} from '../auth.js';
import {pool} from '../db.js';
import {HttpError} from '../types.js';
import {MemoryTreeEventBus} from './event-bus.js';
import {createTreeEventHub} from './event-hub.js';
import {mountTreeEventStream} from './event-stream.js';
import {deleteTreeFixtures} from './test-fixtures.js';
import {createTree, insertNode, loadFilteredTree, loadTreeEventFloor, loadTreeEventHead, loadTreeEvents} from './tree-db.js';
import type {AccessClaims} from '../auth-types.js';

const WAIT = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, predicate: (text: string) => boolean, timeoutMs = 2500, initial = ''): Promise<string> {
  const decoder = new TextDecoder();
  let text = initial;
  const deadline = Date.now() + timeoutMs;
  while (!predicate(text)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out with bytes: ${text}`);
    const result = await Promise.race([
      reader.read(),
      WAIT(remaining).then(() => 'timeout' as const),
    ]);
    if (result === 'timeout') throw new Error(`Timed out with bytes: ${text}`);
    if (result.done) return text;
    text += decoder.decode(result.value, {stream: true});
  }
  return text;
}

async function main() {
  const documentId = randomUUID();
  const contentRoot = randomUUID();
  const contentHidden = randomUUID();
  const rootId = randomUUID();
  const hiddenId = randomUUID();
  const ids = [documentId, contentRoot, contentHidden];
  const access: AccessClaims = {
    actor: {id: 'recipient-viewer', name: 'Recipient Viewer'}, role: 'viewer',
    bucket: 'default', prefix: '', expiresAt: Date.now() + 60_000,
  };
  for (const [id, title] of [[documentId, 'Recipient tree'], [contentRoot, 'Root'], [contentHidden, 'Hidden']] as const) {
    await pool.query(`INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, $3)`, [id, `recipient/${id}`, title]);
  }
  await createTree({documentId, root: {id: rootId, label: 'Root', contentDocumentId: contentRoot, acl: {viewer: ['read']}}});
  await insertNode({id: hiddenId, documentId, parentId: rootId, position: 0, label: 'Secret', contentDocumentId: contentHidden, acl: {}});
  vi.mocked(requireDocumentAccess).mockResolvedValue(access);

  const bus = new MemoryTreeEventBus();
  await bus.start();
  const hub = createTreeEventHub({
    bus,
    loadEvents: (input) => loadTreeEvents(input),
    loadHeadEventSeq: (documents) => loadTreeEventHead(documents),
    loadRetentionFloor: (documents) => loadTreeEventFloor(documents),
    loadSnapshot: ({documentId: id, claims, accessClaims}) => loadFilteredTree({documentId: id, claims, accessClaims}),
    catchUpIntervalMs: 60_000,
  });
  await hub.start();
  const app = express();
  mountTreeEventStream(app, {hub, heartbeatMs: 60_000});
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error instanceof HttpError ? error.status : 500).json({error: 'error'});
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const bus2 = new MemoryTreeEventBus();
  await bus2.start();
  const hub2 = createTreeEventHub({
    bus: bus2,
    loadEvents: (input) => loadTreeEvents(input),
    loadHeadEventSeq: (documents) => loadTreeEventHead(documents),
    loadRetentionFloor: (documents) => loadTreeEventFloor(documents),
    loadSnapshot: ({documentId: id, claims, accessClaims}) => loadFilteredTree({documentId: id, claims, accessClaims}),
    catchUpIntervalMs: 60_000,
  });
  await hub2.start();
  const app2 = express();
  mountTreeEventStream(app2, {hub: hub2, heartbeatMs: 60_000});
  const server2 = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app2.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base2 = `http://127.0.0.1:${(server2.address() as AddressInfo).port}`;
  const controllers: AbortController[] = [];
  const open = async (cursor?: string) => {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await fetch(`${base}/api/events?documents=${documentId}`, {
      signal: controller.signal,
      headers: cursor === undefined ? {} : {'Last-Event-ID': cursor},
    });
    const reader = response.body!.getReader();
    const ready = await readUntil(reader, (text) => text.includes(': ready') || text.includes('tree.snapshot'));
    return {response, reader, ready};
  };
  const openSecond = async (cursor: string) => {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await fetch(`${base2}/api/events?documents=${documentId}`, {
      signal: controller.signal, headers: {'Last-Event-ID': cursor},
    });
    const reader = response.body!.getReader();
    const ready = await readUntil(reader, (text) => text.includes(': ready') || text.includes('tree.snapshot'));
    return {reader, ready};
  };
  const append = async (treeVersion: number, nodeId: string, label: string) => {
    await pool.query(`UPDATE document_nodes SET label = $3 WHERE document_id = $1 AND id = $2`, [documentId, nodeId, label]);
    await pool.query(`UPDATE document_trees SET tree_version = $2 WHERE document_id = $1`, [documentId, treeVersion]);
    const event = await pool.query<{event_seq: string}>(
      `INSERT INTO document_tree_events (id, document_id, tree_version, type, node_id, payload)
       VALUES ($1, $2, $3, 'tree.node.renamed', $4, $5::jsonb) RETURNING event_seq`,
      [randomUUID(), documentId, treeVersion, nodeId, JSON.stringify({type: 'tree.node.renamed', treeVersion, nodeId, label, at: new Date().toISOString()})],
    );
    const eventSeq = Number(event.rows[0]!.event_seq);
    await bus.publish({documentId, eventSeq, treeVersion});
    return eventSeq;
  };
  try {
    const stream = await open();
    // Several hidden descendants and hidden-only versions must produce exactly
    // the same silence as the one-node case, regardless of subtree size.
    for (let index = 0; index < 3; index += 1) {
      const descendantId = randomUUID();
      const contentId = randomUUID();
      ids.push(contentId);
      await pool.query(`INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'Secret size')`, [contentId, `recipient/${contentId}`]);
      await pool.query(
        `INSERT INTO document_nodes (id, document_id, parent_id, position, kind, label, content_document_id, acl)
         VALUES ($1, $2, $3, $4, 'section', 'Secret subtree size', $5, '{}')`,
        [descendantId, documentId, hiddenId, index, contentId],
      );
      await append(2 + index, descendantId, `Secret subtree size ${index}`);
    }
    await append(5, hiddenId, 'Secret changed once');
    await WAIT(350);
    await append(6, hiddenId, 'Secret changed twice with a much longer hidden label');
    const started = Date.now();
    const firstVisible = await append(7, rootId, 'Visible root');
    await append(8, rootId, 'Visible root coalesced');
    const bytes = await readUntil(stream.reader, (text) => text.includes('tree.invalidated'));
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(bytes).not.toContain('Secret');
    expect(bytes).not.toContain(hiddenId);
    expect(bytes).not.toContain('tree.node.renamed');
    expect(bytes).not.toContain('treeVersion');
    expect(bytes).not.toContain(`id: ${firstVisible}`);
    expect((bytes.match(/event: tree\.invalidated/g) ?? [])).toHaveLength(1);
    const cursor = /(?:^|\n)id: ([^\n]+)/.exec(bytes)?.[1];
    expect(cursor).toBeTruthy();
    expect(cursor).not.toMatch(/^\d+$/);

    const replaySetup = open(cursor);
    await append(9, rootId, 'Visible after replay');
    const replay = await replaySetup;
    const replayBytes = replay.ready + await readUntil(replay.reader, (text) => text.includes('tree.invalidated'));
    expect(replayBytes).not.toContain('Secret');
    expect(replayBytes).not.toContain('treeVersion');

    const unknown = await open('forged-raw-cursor');
    const fresh = unknown.ready.includes('tree.snapshot') ? unknown.ready : await readUntil(unknown.reader, (text) => text.includes('tree.snapshot'));
    expect(fresh).toContain('event: tree.snapshot');
    expect(fresh).toContain('Visible after replay');
    expect(fresh).not.toContain('Secret');
    expect(fresh).not.toContain('treeVersion');
    expect(fresh).not.toContain('tree.node.renamed');

    // A second instance has no replay evidence for the first instance's valid
    // cursor. It must refresh rather than silently attaching to the live head.
    vi.mocked(requireDocumentAccess).mockResolvedValue(access);
    const secondStarted = Date.now();
    const second = await openSecond(cursor!);
    const secondBytes = second.ready.includes('tree.snapshot')
      ? second.ready
      : await readUntil(second.reader, (text) => text.includes('tree.snapshot'));
    expect(Date.now() - secondStarted).toBeLessThan(2_000);
    expect(secondBytes).toContain('event: tree.snapshot');
    expect(secondBytes).toContain('Visible after replay');
    expect(secondBytes).not.toContain('Secret');
    expect(secondBytes).not.toContain('treeVersion');
    expect(secondBytes).not.toContain('tree.node.renamed');

    // The identical replay on the owner channel is intentionally detailed.
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      ...access, role: 'owner', actor: {id: 'recipient-owner', name: 'Recipient Owner'},
    });
    const retainedFloor = await loadTreeEventFloor([documentId]);
    const ownerStream = await openSecond(String(Math.max(0, retainedFloor - 1)));
    const ownerBytes = ownerStream.ready + await readUntil(
      ownerStream.reader,
      (text) => text.includes(': ready') && (text.match(/^data: /gm)?.length ?? 0) >= 8,
      2_500,
      ownerStream.ready,
    );
    expect(ownerBytes).toContain('tree.node.renamed');
    expect(ownerBytes).toContain('treeVersion');
    expect(ownerBytes).toContain('Secret subtree size 2');
    expect(ownerBytes).toMatch(/(?:^|\n)id: \d+(?:\n|$)/);
  } finally {
    for (const controller of controllers) controller.abort();
    await hub.stop();
    await hub2.stop();
    await bus.stop();
    await bus2.stop();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await new Promise<void>((resolve) => { server2.close(() => resolve()); });
    await deleteTreeFixtures(ids);
  }
}

describe.skipIf(!TEST_DATABASE_URL)('recipient SSE delivery', () => {
  beforeEach(() => vi.mocked(requireDocumentAccess).mockReset());
  it('proves hidden-only silence, coalesced invalidations, and fresh snapshots on unknown cursors', main, 15_000);
});

afterAll(async () => {
  if (TEST_DATABASE_URL) await pool.end();
});
