// Unit coverage for the Hocuspocus wiring: the server is named after the
// instance, the Redis extension is registered before the Database
// extension, onChange filters redis-origin updates out of history, and the
// debounced store delegates to the transactional revision store (Task 5).
// Redis and Postgres are mocked — this file verifies wiring only.

import {Database} from '@hocuspocus/extension-database';
import {
  OutgoingMessage,
  Server,
  type fetchPayload,
  type onChangePayload,
  type storePayload,
} from '@hocuspocus/server';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

const mocks = vi.hoisted(() => ({
  createRedisExtension: vi.fn(),
  storeDocumentRevision: vi.fn(),
  getDocumentState: vi.fn(),
  getDocumentLocation: vi.fn(),
  authorizeCurrentTreeContent: vi.fn(),
  trackAdmission: vi.fn(),
  releaseConnection: vi.fn(),
  assertUpdateAllowed: vi.fn(),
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

vi.mock('./tree/content-access.js', () => ({
  authorizeCurrentTreeContent: mocks.authorizeCurrentTreeContent,
  TreeForbidden: class TreeForbidden extends Error {},
}));

import {
  buildCollaborationServerConfiguration,
  canEditAnySection,
  internalOperationContext,
  recordCollaborationHistory,
  storeCollaborationHistoryRevision,
  type PinnedTemplate,
} from './collab.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {getInstanceState} from './instance.js';
import type {TreeTemplateManifest} from './templates/tree-manifest.js';
import type {AccessClaims} from './auth-types.js';
import type {TreeRoomInvalidator} from './tree/connection-invalidator.js';

const REDIS_STUB = {priority: 1000};
const INTERNAL_CONTEXT = internalOperationContext({id: 'server', name: 'Server'});

function stubHistory(): HistoryRecorder {
  return {record: vi.fn()} as unknown as HistoryRecorder;
}

function treeRooms(): TreeRoomInvalidator {
  return {
    trackAdmission: mocks.trackAdmission,
    releaseConnection: mocks.releaseConnection,
    assertUpdateAllowed: mocks.assertUpdateAllowed,
    invalidateTree: vi.fn(),
    reconcileNow: vi.fn(),
    close: vi.fn(),
    setBusHealthy: vi.fn(),
    admissionAllowed: () => true,
  };
}

function buildServer(
  history: HistoryRecorder = stubHistory(),
  invalidator?: TreeRoomInvalidator,
) {
  return new Server(buildCollaborationServerConfiguration(history, {
    ...(invalidator === undefined ? {} : {treeRooms: invalidator}),
  }));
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
  mocks.getDocumentLocation.mockReset();
  mocks.getDocumentLocation.mockResolvedValue({id: 'doc-1', bucket: 'default', key: 'doc-1'});
  mocks.authorizeCurrentTreeContent.mockReset();
  mocks.authorizeCurrentTreeContent.mockResolvedValue(null);
  mocks.trackAdmission.mockReset();
  mocks.releaseConnection.mockReset();
  mocks.assertUpdateAllowed.mockReset();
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
      context: INTERNAL_CONTEXT,
      documentName: 'doc-1',
      transactionOrigin: {source: 'redis'},
    } as unknown as onChangePayload);
    expect(history.record).not.toHaveBeenCalled();

    await onChange({
      context: INTERNAL_CONTEXT,
      documentName: 'doc-1',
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
      context: INTERNAL_CONTEXT,
      documentName: 'doc-1',
      transactionOrigin: undefined,
    } as unknown as onChangePayload);
    expect(history.record).toHaveBeenCalledOnce();
  });

  it('stores debounced updates through the transactional revision store', async () => {
    const server = buildServer();
    const state = Buffer.from([1, 2, 3]);

    await databaseExtension(server).configuration.store({
      documentName: 'doc-1',
      lastContext: INTERNAL_CONTEXT,
      state,
    } as unknown as storePayload);

    expect(mocks.storeDocumentRevision).toHaveBeenCalledWith({
      documentId: 'doc-1',
      state,
      instanceId: getInstanceState().id,
      beforeCommit: expect.any(Function),
    });
  });

  it('denies arbitrary missing claims on load/update/store/disconnect and database I/O', async () => {
    const history = stubHistory();
    const server = buildServer(history);
    const config = server.configuration;
    await expect(config.onLoadDocument!({documentName: 'doc-1', context: null} as never)).rejects.toThrow('Authentication required');
    await expect(config.onChange!({documentName: 'doc-1', context: {}} as never)).rejects.toThrow('Authentication required');
    await expect(config.onStoreDocument!({documentName: 'doc-1', lastContext: {}} as never)).rejects.toThrow('Authentication required');
    await expect(config.onDisconnect!({documentName: 'doc-1', context: undefined} as never)).rejects.toThrow('Authentication required');
    await expect(databaseExtension(server).configuration.fetch({documentName: 'doc-1', context: null} as never)).rejects.toThrow('Authentication required');
    await expect(databaseExtension(server).configuration.store({documentName: 'doc-1', lastContext: {user: {}}, state: Buffer.from([1])} as never)).rejects.toThrow('Authentication required');
    expect(history.record).not.toHaveBeenCalled();
    expect(mocks.storeDocumentRevision).not.toHaveBeenCalled();
  });

  it('does not admit schema-3 manifests to document-template collaboration policy', async () => {
    const tree = {schema: 3, kind: 'tree'} as TreeTemplateManifest;
    if (false) {
      // @ts-expect-error A pinned document policy may contain only schema 1/2.
      const invalid: PinnedTemplate = {templateId: 'acme/tree', manifest: tree};
      void invalid;
    }
    const claims = {
      actor: {id: 'u1', name: 'User', color: '#000000'},
      role: 'viewer',
    } as AccessClaims;
    const loader = async () =>
      ({templateId: 'acme/tree', manifest: tree}) as unknown as PinnedTemplate;

    await expect(canEditAnySection('doc-1', claims, loader)).resolves.toBe(false);
  });

  it('rejects hostile raw Yjs bytes before decode and bounds transport allocation', async () => {
    const server = buildServer();
    expect(server.configuration.websocketOptions).toMatchObject({
      maxPayload: expect.any(Number),
    });
    expect(server.configuration.websocketOptions!.maxPayload).toBeLessThan(16 * 1024 * 1024);
    const message = new OutgoingMessage('doc-1')
      .createSyncMessage()
      .writeUpdate(new Uint8Array(262_145))
      .toUint8Array();
    await expect(server.configuration.beforeHandleMessage!({
      documentName: 'doc-1',
      document: new Y.Doc(),
      context: INTERNAL_CONTEXT,
      update: message,
      connection: {context: INTERNAL_CONTEXT},
    } as never)).rejects.toMatchObject({status: 413, code: 'YjsUpdateTooLarge'});
    expect(mocks.storeDocumentRevision).not.toHaveBeenCalled();
  });

  it('stages a valid update on an isolated candidate before the shared document applies it', async () => {
    const server = buildServer();
    const original = new Y.Doc();
    const sender = new Y.Doc();
    sender.getText('body').insert(0, 'valid isolated update');
    const update = Y.encodeStateAsUpdate(sender);
    const message = new OutgoingMessage('doc-1').createSyncMessage().writeUpdate(update).toUint8Array();
    const payload = {
      documentName: 'doc-1', document: original, context: INTERNAL_CONTEXT,
      update: message, connection: {context: INTERNAL_CONTEXT},
    };
    await server.configuration.beforeHandleMessage!(payload as never);
    expect(original.getText('body').toString()).toBe('');
    Y.applyUpdate(original, update);
    await server.configuration.afterHandleMessage!(payload as never);
    expect(original.getText('body').toString()).toBe('valid isolated update');
  });

  it('fences a late pre-revocation update and debounced store at the fresh tree generation', async () => {
    const invalidator = treeRooms();
    const history = stubHistory();
    const server = buildServer(history, invalidator);
    const context = {
      access: {
        actor: {id: 'actor', name: 'Actor'}, bucket: 'default', prefix: '', role: 'editor',
        expiresAt: Date.now() + 60_000,
      } satisfies AccessClaims,
      user: {id: 'actor', name: 'Actor'}, role: 'editor', connectionId: 'connection-old',
      treeId: 'tree-1', treeEventSeq: 4,
    };
    mocks.authorizeCurrentTreeContent.mockResolvedValue({
      treeId: 'tree-1', treeClaims: {role: 'owner'}, capabilities: new Set(['edit']), eventSeq: 5,
    });

    const closeConnections = vi.fn();
    const documents = new Map([['doc-1', new Y.Doc()]]);
    await expect(server.configuration.onChange!({
      documentName: 'doc-1', context, update: new Uint8Array([0, 0]),
      instance: {closeConnections, documents}, document: new Y.Doc(),
      transactionOrigin: {source: 'connection'},
    } as unknown as onChangePayload)).resolves.toBeUndefined();
    expect(closeConnections).toHaveBeenCalledWith('doc-1');
    expect(documents.has('doc-1')).toBe(false);
    expect(history.record).not.toHaveBeenCalled();

    await expect(server.configuration.onDisconnect!({
      documentName: 'doc-1', context,
    } as never)).resolves.toBeUndefined();
    expect(mocks.releaseConnection).toHaveBeenCalledWith('connection-old');

    context.treeEventSeq = 5;
    mocks.authorizeCurrentTreeContent
      .mockResolvedValueOnce({
        treeId: 'tree-1', treeClaims: {role: 'owner'}, capabilities: new Set(['edit']), eventSeq: 5,
      })
      .mockResolvedValueOnce({
        treeId: 'tree-1', treeClaims: {role: 'owner'}, capabilities: new Set(['edit']), eventSeq: 6,
      });
    await databaseExtension(server).configuration.store({
      documentName: 'doc-1', lastContext: context, state: Buffer.from([0, 0]),
    } as unknown as storePayload);
    expect(mocks.storeDocumentRevision).toHaveBeenCalledOnce();
    const storeInput = mocks.storeDocumentRevision.mock.calls[0]![0];
    await expect(storeInput.beforeCommit()).rejects.toMatchObject({code: 'TreeGenerationChanged'});
  });

  it('fences a queued history flush at the update admission generation', async () => {
    const history = stubHistory();
    const invalidator = treeRooms();
    const context = {
      access: {
        actor: {id: 'actor', name: 'Actor'}, bucket: 'default', prefix: '', role: 'editor',
        expiresAt: Date.now() + 60_000,
      } satisfies AccessClaims,
      user: {id: 'actor', name: 'Actor'}, role: 'editor', connectionId: 'history-connection',
      treeId: 'tree-1', treeEventSeq: 5,
    };
    recordCollaborationHistory(history, {
      documentName: 'doc-1', document: new Y.Doc(), context,
      transactionOrigin: {source: 'connection'},
    } as unknown as onChangePayload, invalidator);
    expect(history.record).toHaveBeenCalledOnce();

    await storeCollaborationHistoryRevision({documentId: 'doc-1', state: new Uint8Array([0, 0]), instanceId: 'server-test'});
    const storeInput = mocks.storeDocumentRevision.mock.calls[0]![0];
    expect(storeInput.beforeCommit).toEqual(expect.any(Function));
    mocks.authorizeCurrentTreeContent.mockResolvedValue({
      treeId: 'tree-1', treeClaims: {role: 'owner'}, capabilities: new Set(['edit']), eventSeq: 6,
    });
    await expect(storeInput.beforeCommit()).rejects.toMatchObject({code: 'TreeGenerationChanged'});
  });

  it('fetches documents with the postgres read', async () => {
    const stored = Buffer.from([9]);
    mocks.getDocumentState.mockResolvedValue(stored);
    const server = buildServer();

    const fetched = await databaseExtension(server).configuration.fetch({
      documentName: 'doc-1',
      context: INTERNAL_CONTEXT,
    } as unknown as fetchPayload);

    expect(mocks.getDocumentState).toHaveBeenCalledWith('doc-1');
    expect(fetched).toBe(stored);
  });
});
