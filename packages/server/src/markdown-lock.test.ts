import type {Hocuspocus} from '@hocuspocus/server';
import type {SerializedEditorState} from 'lexical';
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
// test here may reach a live database.
vi.mock('./document-locks.js', () => ({
  withAgentDocumentLock: vi.fn(
    async (_documentId: string, fn: () => Promise<unknown>) => fn(),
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

type FakeConnection = {
  document: Y.Doc;
  transact: (fn: () => void) => Promise<void>;
  disconnect: () => Promise<void>;
  disconnected: boolean;
  transacts: number;
};

/**
 * A test-local Hocuspocus stand-in: `openDirectConnection` hands out a
 * fresh empty `Y.Doc` per call and `transact` just runs the callback.
 */
function fakeHocuspocusWithEmptyDoc() {
  const connections: FakeConnection[] = [];
  const hocuspocus = {
    connections,
    openDirectConnection: async (): Promise<FakeConnection> => {
      const connection: FakeConnection = {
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
    expect(
      markdownFromYState(Y.encodeStateAsUpdate(connection.document)),
    ).toContain('# hello');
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

    // The lock was never acquired, so no direct connection was opened.
    expect(hocuspocus.connections).toHaveLength(0);
  });
});
