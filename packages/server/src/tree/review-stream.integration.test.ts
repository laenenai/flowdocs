import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';

import type {AddressInfo} from 'node:net';
import express, {type NextFunction, type Request, type Response} from 'express';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

vi.mock('../auth.js', () => ({requireDocumentAccess: vi.fn()}));

import {requireDocumentAccess} from '../auth.js';
import type {AccessClaims} from '../auth-types.js';
import {pool} from '../db.js';
import {HttpError} from '../types.js';
import {createTreeEventHub, type TreeEventHub} from './event-hub.js';
import {mountTreeEventStream} from './event-stream.js';
import {
  authorClaims,
  createReviewHarness,
  ownerClaims,
  reviewAuthor,
  reviewOwner,
  reviewerClaims,
  reviewReviewer,
} from './review.test-helpers.js';
import {acceptSection, submitSection} from './section-review.js';
import {acceptTree} from './tree-review.js';
import {
  isPinnedTree,
  loadFilteredTree,
  loadTreeEventHead,
  loadTreeEvents,
} from './tree-db.js';

const harness = createReviewHarness('review-stream');
const WAIT = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.setup();
});

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await harness.cleanup();
});

async function readUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let text = '';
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

function makeHub(): TreeEventHub {
  return createTreeEventHub({
    bus: harnessBus(),
    loadEvents: (input) => loadTreeEvents(input),
    loadHeadEventSeq: (documents) => loadTreeEventHead(documents),
    isPinnedTree: (documentId) => isPinnedTree(documentId),
    loadSnapshot: ({documentId, claims, accessClaims}) =>
      loadFilteredTree({documentId, claims, accessClaims}),
    catchUpIntervalMs: 60_000,
  });
}

let activeBus: import('./event-bus.js').TreeEventBus | undefined;

function harnessBus() {
  if (activeBus === undefined) throw new Error('bus not selected');
  return activeBus;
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
      key: `review-stream/${documentId}`,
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

type OpenStream = {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  abort: AbortController;
};

async function openStream(
  baseUrl: string,
  documentId: string,
  cursor?: string,
): Promise<OpenStream> {
  const abort = new AbortController();
  const response = await fetch(
    `${baseUrl}/api/events?documents=${documentId}`,
    {
      signal: abort.signal,
      headers:
        cursor === undefined ? {} : {'Last-Event-ID': cursor},
    },
  );
  expect(response.status).toBe(200);
  return {reader: response.body!.getReader(), abort};
}

function cursorOf(text: string): string {
  const cursor = /(?:^|\n)id: ([^\n]+)/.exec(text)?.[1];
  if (cursor === undefined) throw new Error(`No SSE cursor in ${text}`);
  return cursor;
}

describe.skipIf(!TEST_DATABASE_URL)('review SSE delivery', () => {
  it('delivers review transitions immediately, to a second instance, and on replay', async () => {
    const fixture = await harness.newTree();
    await harness.setSummary(fixture, 'Ready for streaming review');
    activeBus = fixture.bus;
    const firstHub = makeHub();
    const secondHub = makeHub();
    await firstHub.start();
    await secondHub.start();
    const firstServer = await listen(firstHub);
    const secondServer = await listen(secondHub);
    vi.mocked(requireDocumentAccess).mockResolvedValue({
      role: 'owner',
      actor: {id: 'review-owner', name: 'Tree Owner'},
      bucket: 'default',
      prefix: '',
      treeGrants: [
        {
          treeId: fixture.documentId,
          bucket: 'default',
          prefix: '',
          role: 'owner',
        },
      ],
    } as AccessClaims);

    const first = await openStream(firstServer.baseUrl, fixture.documentId);
    try {
      await readUntil(first.reader, (text) => text.includes(': ready'));
      await submitSection({
        documentId: fixture.documentId,
        nodeId: fixture.overviewNodeId,
        expectedDigest: await harness.digest(fixture),
        actor: reviewAuthor,
        claims: authorClaims,
        deps: {bus: fixture.bus},
      });
      const submitEvent = await readUntil(first.reader, (text) =>
        text.includes('"type":"tree.changed"'),
      );
      expect(submitEvent).toContain('id: ');
      const submitCursor = cursorOf(submitEvent);

      const second = await openStream(secondServer.baseUrl, fixture.documentId);
      try {
        await readUntil(second.reader, (text) => text.includes(': ready'));
        await acceptSection({
          documentId: fixture.documentId,
          nodeId: fixture.overviewNodeId,
          expectedDigest: await harness.digest(fixture),
          actor: reviewReviewer,
          claims: reviewerClaims,
          deps: {bus: fixture.bus},
        });
        const firstAccept = await readUntil(first.reader, (text) =>
          text.includes('"type":"tree.changed"'),
        );
        const secondAccept = await readUntil(second.reader, (text) =>
          text.includes('"type":"tree.changed"'),
        );
        expect(firstAccept).toContain('"type":"tree.changed"');
        expect(secondAccept).toContain('"type":"tree.changed"');

        first.abort.abort();
        await acceptTree({
          documentId: fixture.documentId,
          actor: reviewOwner,
          claims: ownerClaims,
          deps: {bus: fixture.bus},
        });
        const secondAcceptTree = await readUntil(second.reader, (text) =>
          text.includes('"type":"tree.changed"'),
        );
        expect(secondAcceptTree).toContain('"type":"tree.changed"');

        const replay = await openStream(
          firstServer.baseUrl,
          fixture.documentId,
          submitCursor,
        );
        try {
          const replayed = await readUntil(replay.reader, (text) =>
            text.includes('"type":"tree.changed"'),
          );
          expect(replayed).toContain('"type":"tree.changed"');
          expect(replayed).not.toContain(submitCursor);
        } finally {
          replay.abort.abort();
        }
      } finally {
        second.abort.abort();
      }
    } finally {
      first.abort.abort();
      await firstHub.stop();
      await secondHub.stop();
      await firstServer.close();
      await secondServer.close();
      activeBus = undefined;
      await pool.query(
        `DELETE FROM tree_content_invalidations WHERE tree_document_id = $1`,
        [fixture.documentId],
      );
    }
  }, 20_000);
});
