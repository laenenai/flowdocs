// Unit coverage for the Hocuspocus wiring: the server is named after the
// instance, the Redis extension is registered before the Database
// extension, onChange filters redis-origin updates out of history, and the
// debounced store delegates to the transactional revision store (Task 5).
// Redis and Postgres are mocked — this file verifies wiring only.

import {Database} from '@hocuspocus/extension-database';
import {
  Server,
  type fetchPayload,
  type onChangePayload,
  type storePayload,
} from '@hocuspocus/server';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({
  createRedisExtension: vi.fn(),
  storeDocumentRevision: vi.fn(),
  getDocumentState: vi.fn(),
  getDocumentLocation: vi.fn(),
}));

// The real module is loaded so shouldRecordHistory/buildRedisConfig stay
// genuine; only the factory is stubbed so no ioredis client is created.
vi.mock('./redis-extension.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./redis-extension.js')>();
  return {
    ...actual,
    createRedisExtension: mocks.createRedisExtension,
  };
});

vi.mock('./document-persistence.js', () => ({
  storeDocumentRevision: mocks.storeDocumentRevision,
}));

vi.mock('./db.js', () => ({
  getDocumentState: mocks.getDocumentState,
  getDocumentLocation: mocks.getDocumentLocation,
}));

// Only the read-only section decision reaches the pool (through
// loadPinnedTemplate). Returning no row keeps the document unpinned, so a
// viewer stays read-only.
vi.mock('./db-pool.js', () => ({
  pool: {query: vi.fn(async () => ({rows: []}))},
}));

import {signDevToken} from './auth-dev.js';
import {
  buildCollaborationServerConfiguration,
  TOKEN_SYNC_UNAUTHORIZED_REASON,
} from './collab.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {getInstanceState} from './instance.js';

const REDIS_STUB = {priority: 1000};

function stubHistory(): HistoryRecorder {
  return {record: vi.fn()} as unknown as HistoryRecorder;
}

function buildServer(history: HistoryRecorder = stubHistory()) {
  return new Server(buildCollaborationServerConfiguration(history));
}

function databaseExtension(server: Server): Database {
  const extension = server.configuration.extensions.find(
    (candidate) => candidate instanceof Database,
  );
  expect(extension).toBeDefined();
  return extension as Database;
}

beforeEach(() => {
  mocks.createRedisExtension.mockReset();
  mocks.createRedisExtension.mockReturnValue(REDIS_STUB);
  mocks.storeDocumentRevision.mockReset();
  mocks.storeDocumentRevision.mockResolvedValue(undefined);
  mocks.getDocumentState.mockReset();
  mocks.getDocumentState.mockResolvedValue(null);
});

describe('collaboration server configuration', () => {
  it('names the server after the instance and registers redis before database', () => {
    const server = buildServer();

    expect(mocks.createRedisExtension).toHaveBeenCalledOnce();
    expect(mocks.createRedisExtension).toHaveBeenCalledWith(
      expect.objectContaining({
        identifier: env.INSTANCE_ID,
        awaitInitialSyncTimeout: env.REDIS_AWAIT_INITIAL_SYNC_MS,
        prefix: env.REDIS_PREFIX,
      }),
    );
    expect(server.configuration.name).toBe(getInstanceState().id);
    expect(server.configuration.extensions[0]).toBe(REDIS_STUB);
    expect(server.configuration.extensions[1]).toBeInstanceOf(Database);
  });

  it('does not register its own signal handlers (the drain sequence owns shutdown)', () => {
    const server = buildServer();

    // Hocuspocus's built-in SIGINT/SIGTERM handler destroys the server and
    // exits 0 immediately — with it armed, the graceful sequence never gets
    // past its drain delay. index.ts owns signal handling exclusively.
    expect(server.configuration.stopOnSignals).toBe(false);
  });

  it('rejects connections once the instance hosts MAX_WS_CONNECTIONS', async () => {
    const server = buildServer();
    const onConnect = server.configuration.onConnect!;
    const atLimit = {
      instance: {getConnectionsCount: () => env.MAX_WS_CONNECTIONS},
    };

    // Throwing from onConnect is how Hocuspocus rejects a connection: the
    // socket never joins a document and receives permission-denied.
    await expect(
      onConnect(atLimit as never),
    ).rejects.toThrow(/connection limit reached/i);
  });

  it('admits connections while the instance is below MAX_WS_CONNECTIONS', async () => {
    const server = buildServer();
    const onConnect = server.configuration.onConnect!;

    await expect(
      onConnect({
        instance: {getConnectionsCount: () => env.MAX_WS_CONNECTIONS - 1},
      } as never),
    ).resolves.toBeUndefined();
  });

  it('refuses the raw upgrade while the admission gate is down', async () => {
    const server = new Server(
      buildCollaborationServerConfiguration(stubHistory(), {
        gate: {
          admit: () => ({
            ok: false,
            reason: 'postgres unavailable',
          }),
        },
      }),
    );
    const onUpgrade = server.configuration.onUpgrade!;
    const socket = {write: vi.fn(), destroy: vi.fn()};
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    // The refusal answers the HTTP upgrade with a plain 503 and destroys
    // the socket: the client sees a retryable transport error (its own
    // backoff keeps dialing) — never a protocol-level permission-denied,
    // which it would treat as terminal and stop retrying. And the hook
    // resolves rather than throws: a rejected onUpgrade escapes
    // Hocuspocus's upgrade listener as an unhandled rejection.
    await expect(
      onUpgrade({
        request: {} as never,
        socket,
        head: Buffer.alloc(0),
        instance: {} as never,
      } as never),
    ).resolves.toBeUndefined();

    expect(socket.write).toHaveBeenCalledOnce();
    expect(socket.write).toHaveBeenCalledWith(
      'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n',
    );
    expect(socket.destroy).toHaveBeenCalledOnce();
    // The log names the dependency so operators (and the chaos harness)
    // can see WHY the gate is refusing.
    expect(log).toHaveBeenCalledWith(
      'collaboration gate: refusing a new connection — postgres unavailable',
    );
    log.mockRestore();
  });

  it('admits upgrades when the gate is up', async () => {
    const server = new Server(
      buildCollaborationServerConfiguration(stubHistory(), {
        gate: {admit: () => ({ok: true})},
      }),
    );
    const onUpgrade = server.configuration.onUpgrade!;
    const socket = {write: vi.fn(), destroy: vi.fn()};

    await expect(
      onUpgrade({
        request: {} as never,
        socket,
        head: Buffer.alloc(0),
        instance: {} as never,
      } as never),
    ).resolves.toBeUndefined();

    expect(socket.write).not.toHaveBeenCalled();
    expect(socket.destroy).not.toHaveBeenCalled();
  });

  it('keeps the fence gate out of onConnect (permission-denied strands clients)', async () => {
    // onConnect must not enforce the gate even while it is down: a throw
    // here surfaces to the client as permission-denied, which it treats
    // as a permanent authentication failure and never retries — the
    // opposite of the fence contract. The gate refuses at the raw
    // upgrade instead (see the onUpgrade tests above).
    const server = new Server(
      buildCollaborationServerConfiguration(stubHistory(), {
        gate: {
          admit: () => ({ok: false, reason: 'postgres unavailable'}),
        },
      }),
    );

    await expect(
      server.configuration.onConnect!({
        instance: {getConnectionsCount: () => 0},
      } as never),
    ).resolves.toBeUndefined();
  });

  it('ignores redis-origin updates when recording history', async () => {
    const history = stubHistory();
    const server = buildServer(history);
    const onChange = server.configuration.onChange!;

    await onChange({
      transactionOrigin: {source: 'redis'},
    } as unknown as onChangePayload);
    expect(history.record).not.toHaveBeenCalled();

    await onChange({
      transactionOrigin: {source: 'connection'},
    } as unknown as onChangePayload);
    expect(history.record).toHaveBeenCalledOnce();
    expect(history.record).toHaveBeenCalledWith(
      expect.objectContaining({transactionOrigin: {source: 'connection'}}),
    );
  });

  it('records updates without a transaction origin', async () => {
    const history = stubHistory();
    const server = buildServer(history);

    await server.configuration.onChange!({
      transactionOrigin: undefined,
    } as unknown as onChangePayload);
    expect(history.record).toHaveBeenCalledOnce();
  });

  it('stores debounced updates through the transactional revision store', async () => {
    const server = buildServer();
    const state = Buffer.from([1, 2, 3]);

    await databaseExtension(server).configuration.store({
      documentName: 'doc-1',
      state,
    } as unknown as storePayload);

    expect(mocks.storeDocumentRevision).toHaveBeenCalledWith({
      documentId: 'doc-1',
      state,
      instanceId: getInstanceState().id,
    });
  });

  it('fetches documents with the postgres read', async () => {
    const stored = Buffer.from([9]);
    mocks.getDocumentState.mockResolvedValue(stored);
    const server = buildServer();

    const fetched = await databaseExtension(server).configuration.fetch({
      documentName: 'doc-1',
    } as unknown as fetchPayload);

    expect(mocks.getDocumentState).toHaveBeenCalledWith('doc-1');
    expect(fetched).toBe(stored);
  });
});

describe('collaboration token sync', () => {
  const documentName = 'doc-1';

  beforeEach(() => {
    mocks.getDocumentLocation.mockResolvedValue({
      bucket: 'default',
      id: documentName,
      key: documentName,
    });
  });

  it('re-verifies a refreshed token without tearing down the connection', async () => {
    const server = buildServer();
    const connection = {context: {}, readOnly: true};
    const connectionConfig = {readOnly: true};

    const context = await server.configuration.onTokenSync!({
      connection,
      connectionConfig,
      documentName,
      // Dev mode accepts an empty token as the wildcard owner.
      token: '',
    } as never);

    expect(connectionConfig.readOnly).toBe(false);
    expect(connection.readOnly).toBe(false);
    expect(connection.context).toEqual(context);
    expect(context).toMatchObject({role: 'owner'});
  });

  it('applies a read-only refreshed token to the live connection', async () => {
    const server = buildServer();
    const token = await signDevToken({
      bucket: 'default',
      documentId: documentName,
      role: 'viewer',
    });
    const connection = {context: {}, readOnly: false};
    const connectionConfig = {readOnly: false};

    await server.configuration.onTokenSync!({
      connection,
      connectionConfig,
      documentName,
      token,
    } as never);

    expect(connectionConfig.readOnly).toBe(true);
    expect(connection.readOnly).toBe(true);
  });

  it('rejects an invalid refreshed token and fails closed', async () => {
    const server = buildServer();
    const connection = {context: {}, readOnly: false};
    const connectionConfig = {readOnly: false};

    // Pin the literal: the client package duplicates it to recognise the
    // document-connection close Hocuspocus derives from this error.
    expect(TOKEN_SYNC_UNAUTHORIZED_REASON).toBe('token-sync-unauthorized');

    await expect(
      server.configuration.onTokenSync!({
        connection,
        connectionConfig,
        documentName,
        token: 'not-a-jwt',
      } as never),
    ).rejects.toMatchObject({
      code: 4401,
      reason: TOKEN_SYNC_UNAUTHORIZED_REASON,
    });

    expect(connectionConfig.readOnly).toBe(true);
    expect(connection.readOnly).toBe(true);
  });
});
