import './test-auth-setup.test-helpers.js';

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
import {EventEmitter} from 'node:events';
import {createHmac} from 'node:crypto';
import {writeVarUint, writeVarUint8Array} from 'lib0/encoding';

import {beforeEach, describe, expect, it, vi} from 'vitest';
import * as Y from 'yjs';

const mocks = vi.hoisted(() => ({
  createRedisExtension: vi.fn(),
  storeDocumentRevision: vi.fn(),
  getDocumentState: vi.fn(),
  getDocumentLocation: vi.fn(),
  authorizeCurrentTreeContent: vi.fn(),
  replacePlannedTextEdits: vi.fn(),
  trackAdmission: vi.fn(),
  releaseConnection: vi.fn(),
  assertUpdateAllowed: vi.fn(),
  hasOpenAdmission: vi.fn(),
  assertStoreAllowed: vi.fn(),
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

vi.mock('./markdown.js', () => ({
  replacePlannedTextEdits: mocks.replacePlannedTextEdits,
}));


import {mintTestToken} from './test-auth.test-helpers.js';
import {
  buildCollaborationServerConfiguration,
  connectionKey,
  internalOperationContext,
  recordCollaborationHistory,
  storeCollaborationHistoryRevision,
  TOKEN_SYNC_UNAUTHORIZED_REASON,
} from './collab.js';
import {isInternalOperationContext} from './auth-request.js';
import {env} from './env.js';
import type {HistoryRecorder} from './history.js';
import {createSharedRateLimiter, type SharedRateLimiter} from './distributed-rate-limit.js';
import {getInstanceState} from './instance.js';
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
    hasOpenAdmission: mocks.hasOpenAdmission,
    assertStoreAllowed: mocks.assertStoreAllowed,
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
  rateLimiter?: SharedRateLimiter,
) {
  return new Server(buildCollaborationServerConfiguration(history, {
    ...(invalidator === undefined ? {} : {treeRooms: invalidator}),
    ...(rateLimiter === undefined ? {} : {rateLimiter}),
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
  mocks.replacePlannedTextEdits.mockReset();
  mocks.replacePlannedTextEdits.mockResolvedValue({replaced: 1, stale: 0});
  mocks.trackAdmission.mockReset();
  mocks.releaseConnection.mockReset();
  mocks.assertUpdateAllowed.mockReset();
  mocks.hasOpenAdmission.mockReset();
  mocks.hasOpenAdmission.mockReturnValue(true);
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
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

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
    // The event stays structured and bounded; the raw dependency reason is
    // not an operator-controlled log string.
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"errorCode":"RateLimited"'));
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
    const peerStyleMessage = new OutgoingMessage('doc-1').createSyncMessage();
    writeVarUint(peerStyleMessage.encoder, 1);
    writeVarUint8Array(peerStyleMessage.encoder, new Uint8Array(262_145));
    await expect(server.configuration.beforeHandleMessage!({
      documentName: 'doc-1', document: new Y.Doc(), context: INTERNAL_CONTEXT,
      update: peerStyleMessage.toUint8Array(), connection: {context: INTERNAL_CONTEXT},
    } as never)).rejects.toMatchObject({status: 413, code: 'YjsUpdateTooLarge'});
    expect(mocks.storeDocumentRevision).not.toHaveBeenCalled();
  });

  it('authorizes read-only viewer sync traffic as read while still fencing it', async () => {
    const server = buildServer();
    const sender = new Y.Doc();
    sender.getText('body').insert(0, 'viewer handshake state');
    const bytes = new OutgoingMessage('doc-1')
      .createSyncMessage()
      .writeUpdate(Y.encodeStateAsUpdate(sender))
      .toUint8Array();
    const context = {
      access: {
        actor: {id: 'viewer', name: 'Viewer'}, bucket: 'default', prefix: '', role: 'viewer',
        expiresAt: Date.now() + 60_000,
      } satisfies AccessClaims,
      user: {id: 'viewer', name: 'Viewer'}, role: 'viewer',
    };

    // Hocuspocus never applies a read-only connection's state, so its sync
    // traffic is authorized as read instead of closing the viewer as an
    // unauthorized writer.
    await expect(server.configuration.beforeHandleMessage!({
      documentName: 'doc-1', document: new Y.Doc(), context, update: bytes,
      connection: {context, readOnly: true},
    } as never)).resolves.toBeUndefined();

    // The same bytes from a writable connection still require write.
    await expect(server.configuration.beforeHandleMessage!({
      documentName: 'doc-1', document: new Y.Doc(), context, update: bytes,
      connection: {context, readOnly: false},
    } as never)).rejects.toMatchObject({status: 403});

    // The read downgrade does not weaken expiry.
    const expired = {
      ...context,
      access: {...context.access, expiresAt: Date.now() - 1},
    };
    await expect(server.configuration.beforeHandleMessage!({
      documentName: 'doc-1', document: new Y.Doc(), context: expired, update: bytes,
      connection: {context: expired, readOnly: true},
    } as never)).rejects.toMatchObject({status: 401});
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
    expect(mocks.releaseConnection).toHaveBeenCalledWith('connection-old', 'doc-1');

    context.treeEventSeq = 5;
    // The admission may be released, but the store is still allowed at the
    // generation the room was admitted with; if the tree advances before the
    // commit, beforeCommit must reject it.
    mocks.assertStoreAllowed
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('generation'), {code: 'TreeGenerationChanged'});
      });
    await databaseExtension(server).configuration.store({
      documentName: 'doc-1', lastContext: context, state: Buffer.from([0, 0]),
    } as unknown as storePayload);
    expect(mocks.storeDocumentRevision).toHaveBeenCalledOnce();
    const storeInput = mocks.storeDocumentRevision.mock.calls[0]![0];
    await expect(storeInput.beforeCommit()).rejects.toMatchObject({code: 'TreeGenerationChanged'});
    expect(mocks.assertStoreAllowed).toHaveBeenCalledTimes(2);
  });

  it('closes instead of rejecting a claim-free history change on the live server', async () => {
    const invalidator = treeRooms();
    const history = stubHistory();
    const server = buildServer(history, invalidator);
    const closeConnections = vi.fn();
    const documents = new Map([['doc-1', new Y.Doc()]]);

    // Hocuspocus invokes onChange without awaiting it. A server-origin change
    // arriving without a connection context (for example after an expired
    // admission) must close the room, never reject into an unhandled promise
    // that crashes the process for every hosted room.
    await expect(server.configuration.onChange!({
      documentName: 'doc-1',
      context: undefined,
      update: new Uint8Array([0, 0]),
      instance: {closeConnections, documents},
      document: new Y.Doc(),
      transactionOrigin: {source: 'server'},
    } as unknown as onChangePayload)).resolves.toBeUndefined();
    expect(closeConnections).toHaveBeenCalledWith('doc-1');
    expect(documents.has('doc-1')).toBe(false);
    expect(history.record).not.toHaveBeenCalled();
  });

  it('closes only the expired document until the last admission on the shared socket', async () => {
    const invalidator = treeRooms();
    const connectionClosers = new Map<string, () => void>();
    const configuration = buildCollaborationServerConfiguration(stubHistory(), {
      treeRooms: invalidator,
      connectionClosers,
    });
    const webSocket = {close: vi.fn()};
    const context = {connectionId: 'socket-1', treeId: '', treeEventSeq: 0};
    const documentA = {close: vi.fn(), webSocket};
    const documentB = {close: vi.fn(), webSocket};

    await configuration.connected!({
      documentName: 'doc-a', connection: documentA, context,
    } as never);
    await configuration.connected!({
      documentName: 'doc-b', connection: documentB, context,
    } as never);

    // The production wiring looks closers up by the composite key; assert the
    // same key resolves each document's closer.
    const keyA = connectionKey('socket-1', 'doc-a');
    const keyB = connectionKey('socket-1', 'doc-b');
    const closerA = connectionClosers.get(keyA);
    const closerB = connectionClosers.get(keyB);
    expect(closerA).toBeDefined();
    expect(closerB).toBeDefined();

    // doc-a expires while doc-b still holds an open admission on the socket.
    mocks.hasOpenAdmission.mockReturnValue(true);
    closerA!();
    expect(mocks.hasOpenAdmission).toHaveBeenCalledWith('socket-1');
    expect(documentA.close).toHaveBeenCalledWith({code: 1013, reason: 'Collaboration admission expired'});
    expect(webSocket.close).not.toHaveBeenCalled();
    expect(connectionClosers.has(keyA)).toBe(false);
    expect(connectionClosers.has(keyB)).toBe(true);

    // The last admission expires: now the shared raw socket may close.
    mocks.hasOpenAdmission.mockReturnValue(false);
    closerB!();
    expect(documentB.close).toHaveBeenCalledWith({code: 1013, reason: 'Collaboration admission expired'});
    expect(webSocket.close).toHaveBeenCalledWith(1013, 'Collaboration admission expired');
    expect(connectionClosers.has(keyB)).toBe(false);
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
    mocks.assertStoreAllowed.mockImplementation(() => {
      throw Object.assign(new Error('generation'), {code: 'TreeGenerationChanged'});
    });
    await expect(storeInput.beforeCommit()).rejects.toMatchObject({code: 'TreeGenerationChanged'});
  });

  it('stages remote Redis updates before the shared document or receiver is touched', async () => {
    const shared = new Y.Doc();
    shared.getText('body').insert(0, 'x'.repeat(16 * 1024 * 1024 - 32));
    const before = Y.encodeStateAsUpdate(shared);
    expect(before.byteLength).toBeLessThan(16 * 1024 * 1024);
    let receivedUpdate: Uint8Array<ArrayBufferLike> = new Uint8Array();
    const extension = {
      documents: new Map([['doc-1', shared]]),
      instance: {documents: new Map([['doc-1', shared]])},
      handleIncomingMessage: vi.fn(async (_channel: Buffer, _data: Buffer) => {
        Y.applyUpdate(shared, receivedUpdate);
      }),
    };
    const originalReceiver = extension.handleIncomingMessage;
    const subscription = new EventEmitter();
    Object.assign(extension, {sub: subscription});
    // The real extension captures this callback in its constructor, before
    // buildCollaborationServerConfiguration can install any wrappers.
    subscription.on('messageBuffer', originalReceiver);
    mocks.createRedisExtension.mockReturnValue(extension as never);
    buildServer();

    const sender = new Y.Doc();
    sender.getText('body').insert(0, 'remote-overflow');
    receivedUpdate = Y.encodeStateAsUpdate(sender);
    const frame = new OutgoingMessage('doc-1').createSyncMessage().writeUpdate(receivedUpdate).toUint8Array();
    const packet = Buffer.concat([Buffer.from([4]), Buffer.from('peer'), Buffer.from(frame)]);
    subscription.emit('messageBuffer', Buffer.from('peer-channel'), packet);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(originalReceiver).not.toHaveBeenCalled();
    expect(Y.encodeStateAsUpdate(shared)).toEqual(before);

    // Reset the fixture itself to a small legal base for the independent
    // later-delivery assertion; adding to the near-limit base must still fail.
    shared.getText('body').delete(0, shared.getText('body').length);
    shared.getText('body').insert(0, 'base');
    const later = new Y.Doc();
    later.getText('body').insert(0, 'later-valid');
    receivedUpdate = Y.encodeStateAsUpdate(later);
    const laterFrame = new OutgoingMessage('doc-1').createSyncMessage().writeUpdate(receivedUpdate).toUint8Array();
    subscription.emit('messageBuffer', Buffer.from('peer-channel'), Buffer.concat([
      Buffer.from([4]), Buffer.from('peer'), Buffer.from(laterFrame),
    ]));
    await vi.waitFor(() => expect(originalReceiver).toHaveBeenCalledOnce());
    expect(shared.getText('body').toString()).toContain('later-valid');

    // A room's initial peer reply can contain its whole legal document rather
    // than a small incremental delta. It still passes isolated post-merge
    // measurement, but is not an incremental 256 KiB client update.
    const peerDocument = new Y.Doc();
    peerDocument.getText('body').insert(0, 'z'.repeat(400_000));
    const peerState = Y.encodeStateAsUpdate(peerDocument);
    receivedUpdate = peerState;
    const peerReply = new OutgoingMessage('doc-1').createSyncMessage();
    writeVarUint(peerReply.encoder, 1);
    writeVarUint8Array(peerReply.encoder, peerState);
    subscription.emit('messageBuffer', Buffer.from('peer-channel'), Buffer.concat([
      Buffer.from([4]), Buffer.from('peer'), Buffer.from(peerReply.toUint8Array()),
    ]));
    await vi.waitFor(() => expect(originalReceiver).toHaveBeenCalledTimes(2));
    expect(shared.getText('body').toString()).toContain('z'.repeat(400_000));
  },20_000);

  it('enforces replacement aggregate bytes through the stateless mutation hook', async () => {
    const server = buildServer();
    const sendStateless = vi.fn();
    const context = {
      access: {actor: {id: 'actor', name: 'Actor'}, bucket: 'default', prefix: '', role: 'editor'},
      user: {id: 'actor', name: 'Actor'}, role: 'editor', connectionId: 'replace-connection',
    };
    const send = async (edits: Array<Record<string, unknown>>) => {
      await server.configuration.onStateless!({
        documentName: 'doc-1', document: new Y.Doc(),
        connection: {context, sendStateless},
        payload: JSON.stringify({type: 'flowdoc.replace-all', operationId: 'replace-1', edits, estimatedBytes: 1}),
      } as never);
      const response = JSON.parse(sendStateless.mock.calls.at(-1)![0]);
      return response;
    };
    const edit = (replacement: string, nodeKey = 'node-a') => ({
      nodeKey, blockId: `block-${nodeKey}`, textIndex: 0,
      start: 0, end: 1, expected: 'x', replacement,
    });
    await server.configuration.onStateless!({
      documentName: 'doc-1', document: new Y.Doc(),
      connection: {context, sendStateless}, payload: 'opaque-other-protocol',
    } as never);
    expect(sendStateless).not.toHaveBeenCalled();

    const rejected = await send([edit('a'.repeat(40_000)), edit('b'.repeat(25_537), 'node-b')]);
    expect(rejected).toMatchObject({ok: false, status: 413, code: 'ReplacePayloadTooLarge'});
    expect(mocks.replacePlannedTextEdits).not.toHaveBeenCalled();

    const exact = await send([edit('e\u0301'.repeat(32_000)), edit('x'.repeat(1_536), 'node-b')]);
    expect(exact).toMatchObject({ok: true, operationId: 'replace-1'});
    expect(mocks.replacePlannedTextEdits).toHaveBeenCalledOnce();
  });

  it('revalidates a client context and fences a stale tree generation before Replace-All', async () => {
    const invalidator = treeRooms();
    const server = buildServer(stubHistory(), invalidator);
    const sendStateless = vi.fn();
    const context = {
      user: {id: 'client', name: 'Client'},
      role: 'editor',
      access: {actor: {id: 'client', name: 'Client'}, bucket: 'default', prefix: '', role: 'editor'},
      connectionId: 'client-connection',
      treeId: 'tree-1',
      treeEventSeq: 4,
    };
    expect(isInternalOperationContext(context)).toBe(false);
    mocks.authorizeCurrentTreeContent.mockResolvedValue({
      treeId: 'tree-1', treeClaims: {role: 'owner'}, capabilities: new Set(['edit']), eventSeq: 5,
    });

    await expect(server.configuration.onStateless!({
      documentName: 'doc-1',
      document: new Y.Doc(),
      connection: {context, sendStateless},
      payload: JSON.stringify({
        type: 'flowdoc.replace-all',
        operationId: 'stale-generation',
        edits: [{
          nodeKey: 'node-a', blockId: 'block-a', textIndex: 0,
          start: 0, end: 1, expected: 'x', replacement: 'y',
        }],
      }),
    } as never)).rejects.toMatchObject({code: 'TreeGenerationChanged'});
    expect(mocks.replacePlannedTextEdits).not.toHaveBeenCalled();
    expect(sendStateless).not.toHaveBeenCalled();
  });

  it('revalidates a client context and fences a stale tree generation before applying an update', async () => {
    const invalidator = treeRooms();
    const server = buildServer(stubHistory(), invalidator);
    const context = {
      user: {id: 'client', name: 'Client'},
      role: 'editor',
      access: {actor: {id: 'client', name: 'Client'}, bucket: 'default', prefix: '', role: 'editor'},
      connectionId: 'client-connection',
      treeId: 'tree-1',
      treeEventSeq: 4,
    };
    mocks.authorizeCurrentTreeContent.mockResolvedValue({
      treeId: 'tree-1', treeClaims: {role: 'owner'}, capabilities: new Set(['edit']), eventSeq: 5,
    });
    const sender = new Y.Doc();
    sender.getText('body').insert(0, 'stale');
    const update = new OutgoingMessage('doc-1')
      .createSyncMessage()
      .writeUpdate(Y.encodeStateAsUpdate(sender))
      .toUint8Array();

    await expect(server.configuration.beforeHandleMessage!({
      documentName: 'doc-1',
      document: new Y.Doc(),
      context,
      update,
      connection: {context},
    } as never)).rejects.toMatchObject({code: 'TreeGenerationChanged'});
  });

  it('returns a structured ReplacePayloadInvalid response for malformed replacement input', async () => {
    const server = buildServer();
    const sendStateless = vi.fn();
    const context = {
      user: {id: 'client', name: 'Client'},
      role: 'editor',
      access: {actor: {id: 'client', name: 'Client'}, bucket: 'default', prefix: '', role: 'editor'},
      connectionId: 'client-connection',
    };

    await server.configuration.onStateless!({
      documentName: 'doc-1',
      document: new Y.Doc(),
      connection: {context, sendStateless},
      payload: JSON.stringify({
        type: 'flowdoc.replace-all', operationId: 'malformed', edits: [],
      }),
    } as never);

    expect(JSON.parse(sendStateless.mock.calls.at(-1)![0])).toMatchObject({
      type: 'flowdoc.replace-all.result',
      ok: false,
      status: 400,
      code: 'ReplacePayloadInvalid',
    });
    expect(mocks.replacePlannedTextEdits).not.toHaveBeenCalled();
  });

  it('keeps explicit internal operation contexts eligible for readiness probes', () => {
    expect(isInternalOperationContext(INTERNAL_CONTEXT)).toBe(true);
    expect(isInternalOperationContext({user: INTERNAL_CONTEXT.user})).toBe(false);
  });

  it('shares the Replace-All budget across two independent stateless serving configurations',async () => {
    const counts = new Map<string,number>();
    const deps = {
      increment: async (key: string) => { const value = (counts.get(key) ?? 0)+1; counts.set(key,value); return value; },
      hmac: (value: string) => createHmac('sha256',Buffer.alloc(32,10)).update(value).digest('base64url'),
    };
    const first = buildServer(stubHistory(),undefined,createSharedRateLimiter(deps));
    const second = buildServer(stubHistory(),undefined,createSharedRateLimiter(deps));
    const sendStateless = vi.fn();
    const context = {
      access: {actor: {id: 'replace-limit-actor',name: 'Actor'},bucket: 'default',prefix: '',role: 'editor'},
      user: {id: 'replace-limit-actor',name: 'Actor'},role: 'editor',connectionId: 'replace-limit-connection',
    };
    const edit = {nodeKey: 'node-a',blockId: 'block-a',textIndex: 0,start: 0,end: 1,expected: 'x',replacement: 'y'};
    for (let index = 0; index < 5; index += 1) {
      await (index % 2 === 0 ? first : second).configuration.onStateless!({
        documentName: 'doc-1',document: new Y.Doc(),connection: {context,sendStateless},
        payload: JSON.stringify({type: 'flowdoc.replace-all',operationId: `replace-${index}`,edits: [edit]}),
      } as never);
      expect(JSON.parse(sendStateless.mock.calls.at(-1)![0])).toMatchObject({ok: true});
    }
    await first.configuration.onStateless!({
      documentName: 'doc-1',document: new Y.Doc(),connection: {context,sendStateless},
      payload: JSON.stringify({type: 'flowdoc.replace-all',operationId: 'replace-denied',edits: [edit]}),
    } as never);
    expect(JSON.parse(sendStateless.mock.calls.at(-1)![0])).toMatchObject({ok: false,status: 429,code: 'TooManyRequests'});
    expect(mocks.replacePlannedTextEdits).toHaveBeenCalledTimes(5);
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
    const token = await mintTestToken({
      bucket: 'default',
      documentId: documentName,
      role: 'owner',
    });

    const context = await server.configuration.onTokenSync!({
      connection,
      connectionConfig,
      documentName,
      token,
    } as never);

    expect(connectionConfig.readOnly).toBe(false);
    expect(connection.readOnly).toBe(false);
    expect(connection.context).toEqual(context);
    expect(context).toMatchObject({role: 'owner'});
  });

  it('applies a read-only refreshed token to the live connection', async () => {
    const server = buildServer();
    const token = await mintTestToken({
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
