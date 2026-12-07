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

import {buildCollaborationServerConfiguration} from './collab.js';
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

  it('rejects new connections while the admission gate is down', async () => {
    // No gate configured = the legacy default (tests, old callers):
    // admission depends only on the connection cap.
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
    const onConnect = server.configuration.onConnect!;

    // Throwing from onConnect is Hocuspocus's rejection contract: the
    // fence reason rides the error so logs name the dependency.
    await expect(
      onConnect({
        instance: {getConnectionsCount: () => 0},
      } as never),
    ).rejects.toThrow('collaboration unavailable: postgres unavailable');
  });

  it('admits connections when the gate is up', async () => {
    const server = new Server(
      buildCollaborationServerConfiguration(stubHistory(), {
        gate: {admit: () => ({ok: true})},
      }),
    );
    const onConnect = server.configuration.onConnect!;

    await expect(
      onConnect({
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
