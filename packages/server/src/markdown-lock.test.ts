import type {Hocuspocus} from '@hocuspocus/server';
import type {SerializedEditorState} from 'lexical';
import type {PoolClient} from 'pg';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

import {getDevUser} from './auth.js';
import {
  DocumentLockTimeoutError,
  withAgentDocumentLock,
} from './document-locks.js';
import {readStoredState} from './document-store.js';
import {
  exportDocumentMarkdown,
  importDocumentMarkdown,
  listBlocks,
  markdownFromYState,
  restoreDocumentFromJSON,
} from './markdown.js';

// The Postgres lock seam: every agent write must pass through it, and no
// test here may reach a live database. The lock hands its held client to
// the callback; the base check must read through that same client instead
// of checking out a second pooled connection.
const mocks = vi.hoisted(() => ({
  lockClient: {query: vi.fn()},
}));

vi.mock('./document-locks.js', () => ({
  withAgentDocumentLock: vi.fn(
    async (
      _documentId: string,
      fn: (client: unknown) => Promise<unknown>,
    ) => fn(mocks.lockClient),
  ),
  DocumentLockTimeoutError: class extends Error {},
  documentLocks: {
    withAgentLock: vi.fn(),
    withTransaction: vi.fn(),
  },
  createDocumentLocks: vi.fn(),
}));

vi.mock('./document-store.js', () => ({
  readStoredState: vi.fn(),
  resolveDocumentKey: vi.fn(),
  writeStoredState: vi.fn(),
}));

// `importDocumentMarkdown` reads the document's digest version before it
// takes the room, and the restore guard reads the documents/document_blocks
// rows on the lock-held client. Keep both off the default template schema.
vi.mock('./db-pool.js', () => ({
  pool: {
    query: vi.fn(async () => ({rows: [{digest_version: 1}]})),
  },
}));

type FakeConnection = {
  document: Y.Doc | null;
  transact: (fn: () => void) => Promise<void>;
  disconnect: () => Promise<void>;
  disconnected: boolean;
  transacts: number;
};

/**
 * A test-local Hocuspocus stand-in: `openDirectConnection` hands out the
 * given document (a fresh empty `Y.Doc` by default, or `null` to simulate a
 * failed room load) and `transact` just runs the callback.
 */
function fakeHocuspocusWithEmptyDoc(document: Y.Doc | null = new Y.Doc()) {
  const connections: FakeConnection[] = [];
  const hocuspocus = {
    connections,
    openDirectConnection: async (): Promise<FakeConnection> => {
      const connection: FakeConnection = {
        document,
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
  return hocuspocus as unknown as Hocuspocus & {
    connections: FakeConnection[];
  };
}

const EMPTY_EDITOR_STATE = {
  root: {
    type: 'root',
    children: [],
    direction: null,
    format: '',
    indent: 0,
    version: 0,
  },
} as unknown as SerializedEditorState;

function persistedStateAheadOfRoom(): Uint8Array {
  const persisted = new Y.Doc();
  persisted.getText('t').insert(0, 'persisted on another instance');
  return Y.encodeStateAsUpdate(persisted);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readStoredState).mockResolvedValue(null);
  // The restore guard runs on the lock-held client: answer its two reads.
  vi.mocked(mocks.lockClient.query).mockImplementation(
    async (sql: string) =>
      (sql.includes('document_blocks')
        ? {rows: []}
        : {rows: [{digest_version: 1}]}) as never,
  );
});

describe('agent document writes', () => {
  it('runs the write inside the postgres agent lock', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();

    await importDocumentMarkdown(hocuspocus, 'doc-1', '# hello', getDevUser());

    expect(withAgentDocumentLock).toHaveBeenCalledWith(
      'doc-1',
      expect.any(Function),
    );
    const connection = hocuspocus.connections[0];
    expect(connection.transacts).toBe(1);
    const room = connection.document;
    if (room === null) {
      throw new Error('expected the fake room to load');
    }
    expect(markdownFromYState(Y.encodeStateAsUpdate(room))).toContain(
      '# hello',
    );
  });

  it('takes the same lock for a version restore', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();

    await restoreDocumentFromJSON(
      hocuspocus,
      'doc-1',
      EMPTY_EDITOR_STATE,
      getDevUser(),
    );

    expect(withAgentDocumentLock).toHaveBeenCalledWith(
      'doc-1',
      expect.any(Function),
    );
  });

  it('takes the lock for read paths as well', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();

    await listBlocks(hocuspocus, 'doc-1');

    expect(withAgentDocumentLock).toHaveBeenCalledWith(
      'doc-1',
      expect.any(Function),
    );
  });

  it('rejects a stale-base write without mutating and disconnects the room', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();
    vi.mocked(readStoredState).mockResolvedValue(persistedStateAheadOfRoom());

    await expect(
      importDocumentMarkdown(hocuspocus, 'doc-1', '# hello', getDevUser()),
    ).rejects.toMatchObject({status: 503, code: 'DocumentSyncPending'});

    const connection = hocuspocus.connections[0];
    expect(connection.transacts).toBe(0);
    expect(connection.disconnected).toBe(true);
  });

  it('rejects a stale-base read with a retryable error', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();
    vi.mocked(readStoredState).mockResolvedValue(persistedStateAheadOfRoom());

    await expect(
      exportDocumentMarkdown(hocuspocus, 'doc-1'),
    ).rejects.toMatchObject({status: 503, code: 'DocumentSyncPending'});

    expect(hocuspocus.connections[0].disconnected).toBe(true);
  });

  it('returns a retryable error when the agent lock times out', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();
    vi.mocked(withAgentDocumentLock).mockRejectedValueOnce(
      new DocumentLockTimeoutError('doc-1', 10_000),
    );

    await expect(
      importDocumentMarkdown(hocuspocus, 'doc-1', '# hello', getDevUser()),
    ).rejects.toMatchObject({
      status: 503,
      code: 'DocumentLockTimeout',
      message: 'Document is busy; retry',
    });

    // The room opens BEFORE the lock is acquired (pool-deadlock fix), so a
    // lock timeout leaves a connection open at the moment it fires — the
    // finally must still disconnect it, and nothing may have been written.
    expect(hocuspocus.connections).toHaveLength(1);
    expect(hocuspocus.connections[0].disconnected).toBe(true);
    expect(hocuspocus.connections[0].transacts).toBe(0);
  });

  it('runs the base check on the client held by the agent lock', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc();

    await listBlocks(hocuspocus, 'doc-1');

    // No second pool checkout: the stored-state read must reuse the
    // lock-held client, not ask the shared pool for another connection.
    expect(readStoredState).toHaveBeenCalledWith('doc-1', mocks.lockClient);
  });

  it('opens the room before acquiring the agent lock', async () => {
    // The pool-deadlock fix: a non-resident room load performs its own
    // pool checkout (the Hocuspocus database fetch), so it must run while
    // this path holds no pool client — i.e. before the lock is acquired.
    const order: string[] = [];
    vi.mocked(withAgentDocumentLock).mockImplementationOnce(
      async (
        _documentId: string,
        fn: (client: PoolClient) => Promise<unknown>,
        _options?: {timeoutMs?: number},
      ) => {
        order.push('lock-acquired');
        return fn(mocks.lockClient as unknown as PoolClient);
      },
    );
    const hocuspocus = {
      connections: [] as unknown[],
      openDirectConnection: async () => {
        order.push('room-opened');
        const connection = {
          document: new Y.Doc(),
          transact: async (fn: () => void) => {
            fn();
          },
          disconnect: async () => undefined,
          disconnected: false,
        };
        hocuspocus.connections.push(connection);
        return connection;
      },
    } as unknown as Hocuspocus & {connections: unknown[]};

    await listBlocks(hocuspocus, 'doc-1');

    expect(order).toEqual(['room-opened', 'lock-acquired']);
  });

  it('disconnects the direct connection when the room fails to load', async () => {
    const hocuspocus = fakeHocuspocusWithEmptyDoc(null);

    await expect(listBlocks(hocuspocus, 'doc-1')).rejects.toThrow(
      'Document not loaded: doc-1',
    );

    expect(hocuspocus.connections[0].disconnected).toBe(true);
  });
});
