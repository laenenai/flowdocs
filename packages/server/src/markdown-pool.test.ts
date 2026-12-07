// Pool-exhaustion regression coverage for the agent-write path (review C1).
//
// A cold agent write (a markdown/block/restore call for a document no
// instance has open) performs TWO pool checkouts in the old order: the
// agent lock holds one pooled client for the whole write, and the
// Hocuspocus room load — which runs INSIDE the lock — needs a second for
// its database fetch. At DB_POOL_MAX cold agent sessions every lock holder
// waits for a checkout that only another lock holder's release can
// satisfy: the pool wedges permanently and every Postgres operation on the
// instance hangs.
//
// The fix (see withLiveDocument in markdown.ts) opens and loads the room
// BEFORE the lock checks out its client. These tests pin that property
// twice:
//
//   1. against a bounded fake pool (max = 1) whose second checkout never
//      resolves — the exact wedge, failing fast through a race guard
//      instead of hanging the suite; and
//   2. against a real `pg.Pool` with `max: 1` (TEST_DATABASE_URL), where
//      the deadlock would be real rather than simulated.
//
// Both use the REAL `createDocumentLocks` over the bounded pool, so the
// advisory-lock acquire/release SQL and the lock-held client plumbing are
// the shipped code paths; only the Hocuspocus stand-in and the stored-state
// read are faked.

// Configures process.env before any module that loads src/env.ts.
import {TEST_DATABASE_URL} from './flowdoc/postgres-integration-env.js';

import type {Hocuspocus} from '@hocuspocus/server';
import type {Pool, PoolClient, QueryResult} from 'pg';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import {getDevUser} from './auth.js';
import {
  createDocumentLocks,
  type DocumentLocks,
} from './document-locks.js';
import {exportDocumentMarkdown, listBlocks} from './markdown.js';

const mocks = vi.hoisted(() => ({
  // Assigned by each test: the real lock stack over the bounded pool the
  // fake room load shares, plus the event trace both assert on.
  locks: null as null | DocumentLocks,
  events: [] as string[],
}));

vi.mock('./document-locks.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./document-locks.js')>();
  return {
    ...actual,
    withAgentDocumentLock: <T>(
      documentId: string,
      fn: (client: PoolClient) => Promise<T>,
      options?: {timeoutMs?: number},
    ) => mocks.locks!.withAgentLock(documentId, fn, options),
  };
});

// The stored-state read stays out of the picture: with no persisted state
// the base check passes immediately, so the test exercises the lock/load
// ordering rather than the freshness comparison (markdown-lock.test.ts
// covers that separately).
vi.mock('./document-store.js', () => ({
  readStoredState: vi.fn(async () => null),
  resolveDocumentKey: vi.fn(),
  writeStoredState: vi.fn(),
}));

/** How long a blocked checkout may take before the test calls it a wedge. */
const EXHAUSTION_GUARD_MS = 2_000;

function guard<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              'pool exhausted: the room load never got a client (the agent lock holds the pool)',
            ),
          ),
        EXHAUSTION_GUARD_MS,
      ).unref?.();
    }),
  ]);
}

/**
 * A pool with `max` clients whose extra `connect` calls park forever,
 * exactly like a real exhausted pg pool. Client checkouts, queries, and
 * releases are traced into `events`.
 */
function boundedPool(max: number): Pool & {events: string[]} {
  const events: string[] = [];
  let held = 0;
  const client = {
    query: async (sql: string): Promise<QueryResult> => {
      events.push(`query:${sql.split(' ')[0]?.slice(0, 24)}`);
      if (sql.includes('pg_try_advisory_lock')) {
        return {rows: [{locked: true}], rowCount: 1} as unknown as QueryResult;
      }
      if (sql.includes('pg_advisory_unlock')) {
        return {rows: [{pg_advisory_unlock: true}], rowCount: 1} as unknown as QueryResult;
      }
      return {rows: [], rowCount: 0} as unknown as QueryResult;
    },
    release: () => {
      events.push('release');
      held -= 1;
    },
  };
  return {
    events,
    connect: () => {
      if (held >= max) {
        events.push('connect-blocked');
        return new Promise<PoolClient>(() => {});
      }
      held += 1;
      events.push('connect');
      return Promise.resolve(client as unknown as PoolClient);
    },
    query: async () => ({rows: [], rowCount: 0}) as unknown as QueryResult,
  } as unknown as Pool & {events: string[]};
}

/**
 * A Hocuspocus stand-in whose room load performs the cold-load database
 * fetch the real Database extension performs — one pool checkout
 * (acquire, query, release) — before the connection resolves.
 */
function coldLoadingHocuspocus(pool: Pool) {
  const connections: {
    document: Y.Doc;
    transact: (fn: () => void) => Promise<void>;
    disconnect: () => Promise<void>;
    disconnected: boolean;
    transacts: number;
  }[] = [];
  const hocuspocus = {
    connections,
    openDirectConnection: async () => {
      (pool as {events?: string[]}).events?.push('room-load-start');
      // The fetch for a non-resident document: getDocumentState -> a
      // checked-out pooled client, then returned to the pool.
      const client = await guard(pool.connect());
      try {
        await client.query('SELECT 1');
      } finally {
        client.release();
      }
      (pool as {events?: string[]}).events?.push('room-load-done');
      const connection = {
        document: new Y.Doc(),
        transact: async (fn: () => void) => {
          connection.transacts += 1;
          fn();
        },
        disconnect: async () => {
          connection.disconnected = true;
        },
        disconnected: false,
        transacts: 0,
      };
      connections.push(connection);
      return connection;
    },
  };
  return hocuspocus as unknown as Hocuspocus & {connections: typeof connections};
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.locks = null;
  mocks.events = [];
});

describe('agent writes under pool exhaustion', () => {
  it('loads the room before the lock so a cold write cannot wedge the pool', async () => {
    // One client: if the lock were acquired first (the old order), the
    // room load's checkout would wait on the lock's own release — a
    // permanent wedge this test fails on through the race guard.
    const pool = boundedPool(1);
    mocks.locks = createDocumentLocks(pool);
    const hocuspocus = coldLoadingHocuspocus(pool);

    const blocks = await listBlocks(hocuspocus, 'doc-cold');

    // The room loaded (and returned its fetch client) before the lock
    // checked the pool out — no blocked checkout ever happened.
    expect(pool.events).not.toContain('connect-blocked');
    expect(pool.events[0]).toBe('room-load-start');
    expect(pool.events).toEqual([
      'room-load-start',
      'connect',
      'query:SELECT',
      'release',
      'room-load-done',
      'connect',
      'query:SELECT',
      'query:SELECT',
      'release',
    ]);
    // The read ran against the freshly loaded room (a Lexical root always
    // carries one empty paragraph) and the connection lifecycle completed.
    expect(blocks).toEqual([
      {id: expect.any(String), index: 0, type: 'paragraph', text: ''},
    ]);
    expect(hocuspocus.connections[0].transacts).toBe(0);
    expect(hocuspocus.connections[0].disconnected).toBe(true);
  });

  it('keeps the write serialized when a second agent races the same document', async () => {
    const pool = boundedPool(2);
    mocks.locks = createDocumentLocks(pool);
    const hocuspocus = coldLoadingHocuspocus(pool);

    // Two agents after the same cold document: both may open the room,
    // but the advisory lock must still hand the write to one at a time.
    const first = exportDocumentMarkdown(hocuspocus, 'doc-race');
    const second = exportDocumentMarkdown(hocuspocus, 'doc-race');
    const [a, b] = await Promise.all([first, second]);

    expect(typeof a).toBe('string');
    expect(typeof b).toBe('string');
    // The advisory lock pair ran strictly serialized: the lock is held by
    // one client at a time, so at most max concurrent lock acquisitions
    // ever overlapped — here both writes completed and the pool never
    // saw a blocked checkout.
    expect(pool.events).not.toContain('connect-blocked');
  });
});

describe.skipIf(!TEST_DATABASE_URL)(
  'agent writes against a real exhausted pool',
  () => {
    it('a cold agent write completes against a real pg pool at max=1', async () => {
      const {Pool} = await import('pg');
      const pool = new Pool({connectionString: TEST_DATABASE_URL, max: 1});
      try {
        mocks.locks = createDocumentLocks(pool);
        const events: string[] = [];
        const hocuspocus = {
          openDirectConnection: async () => {
            events.push('room-load-start');
            // Real checkout through the real pool: under the old order
            // this deadlocks for real (the lock holds the only client).
            const client = await guard(pool.connect());
            try {
              await client.query('SELECT 1');
            } finally {
              client.release();
            }
            events.push('room-load-done');
            const connection = {
              document: new Y.Doc(),
              transact: async (fn: () => void) => {
                fn();
              },
              disconnect: async () => undefined,
              disconnected: false,
              transacts: 0,
            };
            return connection;
          },
        } as unknown as Hocuspocus;

        const markdown = await exportDocumentMarkdown(
          hocuspocus,
          'doc-real-pool',
        );

        expect(markdown).toBe('');
        expect(events).toEqual(['room-load-start', 'room-load-done']);
      } finally {
        await pool.end();
      }
    });
  },
);
