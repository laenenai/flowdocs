import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import type {AddressInfo} from 'node:net';
import express, {type NextFunction, type Request, type Response} from 'express';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({requireDocumentAccess: vi.fn()}));

import {requireDocumentAccess} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db.js';
import {HttpError} from '../types.js';
import {renameTreeNode} from './authoring.js';
import {createTreeEventHub, type TreeEventHub} from './event-hub.js';
import {mountTreeEventStream} from './event-stream.js';
import {
  createReviewHarness,
  ownerClaims,
  reviewAuthor,
  reviewManifest,
} from './review.test-helpers.js';
import {isPinnedTree, loadFilteredTree, loadTreeEventHead, loadTreeEvents} from './tree-db.js';
import type {TreeTemplateManifest} from '../templates/tree-manifest.js';

const harness = createReviewHarness('section-recipient');
const WAIT = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The review tree plus a sibling section, so a section-scoped stream has both
 * an in-scope and an out-of-scope section to distinguish.
 */
function twoSectionManifest(id: string): TreeTemplateManifest {
  const manifest = reviewManifest(id);
  const root = manifest.tree.root;
  root.children = [
    ...(root.children ?? []),
    {
      key: 'details',
      type: 'details',
      label: 'Details',
      authoring: {presence: 'optional', initial: 'included'},
      children: [],
    },
  ];
  return manifest;
}

/**
 * A single continuous reader for one SSE response. Reading through one pump
 * avoids abandoning a `read()` promise on a timed wait, which would otherwise
 * swallow the next event.
 */
function collect(reader: ReadableStreamDefaultReader<Uint8Array>): {
  waitFor(predicate: (text: string) => boolean, timeoutMs?: number): Promise<string>;
  silence(windowMs?: number): Promise<string>;
} {
  const decoder = new TextDecoder();
  let text = '';
  let done = false;
  let failure: unknown;
  void (async () => {
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) {
          done = true;
          return;
        }
        text += decoder.decode(next.value, {stream: true});
      }
    } catch (error) {
      failure = error;
      done = true;
    }
  })();

  return {
    async waitFor(predicate, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(text)) {
        if (failure !== undefined) throw failure;
        if (done) throw new Error(`Stream ended before match: ${text}`);
        if (Date.now() >= deadline) {
          throw new Error(`Timed out with bytes: ${text}`);
        }
        await WAIT(25);
      }
      return text;
    },
    async silence(windowMs = 600) {
      const before = text.length;
      await WAIT(windowMs);
      return text.slice(before);
    },
  };
}

function cursorOf(text: string): string {
  const cursor = /(?:^|\n)id: ([^\n]+)/.exec(text)?.[1];
  if (cursor === undefined) throw new Error(`No SSE cursor in ${text}`);
  return cursor;
}

let activeBus: import('./event-bus.js').TreeEventBus | undefined;

function makeHub(): TreeEventHub {
  return createTreeEventHub({
    bus: (() => {
      if (activeBus === undefined) throw new Error('bus not selected');
      return activeBus;
    })(),
    loadEvents: (input) => loadTreeEvents(input),
    loadHeadEventSeq: (documents) => loadTreeEventHead(documents),
    isPinnedTree: (documentId) => isPinnedTree(documentId),
    loadSnapshot: ({documentId, claims, accessClaims}) =>
      loadFilteredTree({documentId, claims, accessClaims}),
    catchUpIntervalMs: 60_000,
  });
}

async function listen(hub: TreeEventHub): Promise<{
  baseUrl: string;
  close(): Promise<void>;
}> {
  const app = express();
  mountTreeEventStream(app, {
    hub,
    heartbeatMs: 60_000,
    loadTreeAccess: async ({documentId}) => ({
      bucket: 'default',
      key: `section-recipient/${documentId}`,
      pinned: await isPinnedTree(documentId),
    }),
  });
  app.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const status = error instanceof HttpError ? error.status : 500;
      res.status(status).json({error: 'error'});
    },
  );
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function openStream(
  baseUrl: string,
  documentId: string,
  cursor?: string,
): Promise<{
  reader: ReadableStreamDefaultReader<Uint8Array>;
  abort: AbortController;
}> {
  const abort = new AbortController();
  const response = await fetch(`${baseUrl}/api/events?documents=${documentId}`, {
    signal: abort.signal,
    headers: cursor === undefined ? {} : {'Last-Event-ID': cursor},
  });
  expect(response.status).toBe(200);
  return {reader: response.body!.getReader(), abort};
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup();
});

afterAll(
  async () => {
    if (!TEST_DATABASE_URL) return;
    await harness.cleanup();
  },
  30_000,
);

describe.skipIf(!TEST_DATABASE_URL)('section-recipient SSE delivery', () => {
  it('delivers only the granted section and never leaks a sibling section', async () => {
    const fixture = await harness.newTreeWithManifest(twoSectionManifest);
    await harness.setSummary(fixture, 'Ready for a section-scoped stream');
    const details = await pool.query<{
      id: string;
      content_document_id: string;
      label: string;
    }>(
      `SELECT id, content_document_id, label FROM document_nodes
        WHERE document_id = $1 AND label = 'Details'`,
      [fixture.documentId],
    );
    const detailsNode = details.rows[0];
    if (detailsNode === undefined) throw new Error('Details section missing');

    activeBus = fixture.bus;
    const hub = makeHub();
    await hub.start();
    const server = await listen(hub);

    const access: AccessClaims = {
      role: 'editor',
      actor: reviewAuthor,
      bucket: 'default',
      prefix: '',
      expiresAt: Date.now() + 60_000,
      treeGrants: [
        {
          treeId: fixture.documentId,
          bucket: 'default',
          prefix: '',
          role: 'editor',
          nodeId: fixture.overviewNodeId,
          documentId: fixture.contentDocumentId,
        },
      ],
    };
    vi.mocked(requireDocumentAccess).mockResolvedValue(access);

    const stream = await openStream(server.baseUrl, fixture.documentId);
    try {
      const live = collect(stream.reader);
      await live.waitFor((text) => text.includes(': ready'));

      // A structural change outside the grant is invisible to this stream.
      const current = await pool.query<{tree_version: number}>(
        `SELECT tree_version FROM document_trees WHERE document_id = $1`,
        [fixture.documentId],
      );
      const detailsRename = await renameTreeNode({
        documentId: fixture.documentId,
        baseVersion: Number(current.rows[0]!.tree_version),
        nodeId: detailsNode.id,
        label: 'Renamed details',
        actor: reviewAuthor,
        claims: ownerClaims,
        bus: fixture.bus,
      });
      expect(await live.silence()).not.toContain('event:');
      expect(detailsRename.treeVersion).toBeGreaterThan(
        Number(current.rows[0]!.tree_version),
      );

      // A change to the granted section invalidates the projection, and the
      // opaque delivery carries no tree version or owner audit payload.
      const firstOverviewRename = await renameTreeNode({
        documentId: fixture.documentId,
        baseVersion: detailsRename.treeVersion,
        nodeId: fixture.overviewNodeId,
        label: 'Renamed overview',
        actor: reviewAuthor,
        claims: ownerClaims,
        bus: fixture.bus,
      });
      expect(firstOverviewRename.treeVersion).toBeGreaterThan(
        detailsRename.treeVersion,
      );
      const invalidated = await live.waitFor((text) =>
        text.includes('event: tree.invalidated'),
      );
      expect(invalidated).toContain('event: tree.invalidated');
      expect(invalidated).not.toContain('tree.node.renamed');
      expect(invalidated).not.toContain(detailsNode.id);
      expect(invalidated).not.toContain('"treeVersion"');
      expect(invalidated).not.toContain('Renamed details');

      // Another in-scope change advances the cursor; replaying from the first
      // cursor reports the difference without ever mentioning the sibling.
      const secondOverviewRename = await renameTreeNode({
        documentId: fixture.documentId,
        baseVersion: firstOverviewRename.treeVersion,
        nodeId: fixture.overviewNodeId,
        label: 'Renamed overview twice',
        actor: reviewAuthor,
        claims: ownerClaims,
        bus: fixture.bus,
      });
      expect(secondOverviewRename.treeVersion).toBeGreaterThan(
        firstOverviewRename.treeVersion,
      );
      await live.waitFor((text) => text.split('event: tree.invalidated').length >= 3);
      const cursor = cursorOf(invalidated);
      const replay = await openStream(
        server.baseUrl,
        fixture.documentId,
        cursor,
      );
      try {
        const replayLive = collect(replay.reader);
        const replayBytes = await replayLive.waitFor((text) =>
          text.includes('event: tree.invalidated'),
        );
        expect(replayBytes).toContain('event: tree.invalidated');
        expect(replayBytes).not.toContain(detailsNode.id);
        expect(replayBytes).not.toContain('Renamed details');
        expect(replayBytes).not.toContain('tree.node.renamed');
      } finally {
        replay.abort.abort();
      }

      // An unknown cursor refreshes with the scoped snapshot: the bound section
      // only, with no sibling, root, or global tree version.
      const fresh = await openStream(server.baseUrl, fixture.documentId, 'forged-raw-cursor');
      try {
        const freshLive = collect(fresh.reader);
        const initial = await freshLive.waitFor((text) =>
          text.includes('tree.snapshot'),
        );
        expect(initial).toContain('event: tree.snapshot');
        expect(initial).toContain('Renamed overview twice');
        expect(initial).toContain(fixture.overviewNodeId);
        expect(initial).not.toContain(detailsNode.id);
        expect(initial).not.toContain('Details');
        expect(initial).not.toContain(detailsNode.content_document_id);
        expect(initial).not.toContain('"treeVersion"');
      } finally {
        fresh.abort.abort();
      }
    } finally {
      stream.abort.abort();
      await hub.stop();
      await server.close();
      activeBus = undefined;
      await pool.query(
        `DELETE FROM tree_content_invalidations WHERE tree_document_id = $1`,
        [fixture.documentId],
      );
    }
  }, 20_000);
});
