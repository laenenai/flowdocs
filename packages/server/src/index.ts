import {pathToFileURL} from 'node:url';

import type {Server as HttpServer} from 'node:http';

import {Redis as RedisClient} from 'ioredis';
import * as Y from 'yjs';

import {createApi} from './api.js';
import {assertStorageConfigured} from './assets.js';
import {assertClaimsAccess} from './auth.js';
import {assertAuthVerifierConfigured} from './auth-request.js';
import {
  startCollaborationServer,
  storeCollaborationHistoryRevision,
  type CollaborationGate,
} from './collab.js';
import {
  assertEncryptionConfigured,
  clearDocumentKeyCache,
} from './crypto.js';
import {getDocumentLocation, pool} from './db.js';
import {hasRestrictedRuntimeDatabaseRole} from './db-pool.js';
import {startDocumentEventBridge} from './document-events.js';
import {storeDocumentRevision} from './document-persistence.js';
import {env} from './env.js';
import {reconcileRoomsAtFenceRecovery} from './fence-recovery.js';
import {startFlowdocImportJanitor} from './flowdoc/import-service.js';
import {HistoryRecorder} from './history.js';
import {createInstanceState} from './instance.js';
import {authorizeCurrentTreeContent} from './tree/content-access.js';
import {
  actualTreeRouteCoverage,
  assertHocuspocusHookBehavior,
  assertTreeAuthorizerCoverage,
  hocuspocusTreeCoverage,
} from './tree/route-coverage.js';
import {PostgresTreeEventBus} from './tree/event-bus.js';
import {PostgresContentChangeListener} from './content-events.js';
import {PostgresCommentEventListener} from './comment-events.js';
import {createTreeEventHub} from './tree/event-hub.js';
import {sweepContentInvalidations} from './tree/review-db.js';
import {
  isPinnedTree,
  loadFilteredTree,
  loadTreeEventFloor,
  loadTreeEventHead,
  loadTreeEvents,
} from './tree/tree-db.js';
import {
  documentLifecycleListenerUp,
  metrics,
  dependencyUp,
  redisHeartbeatRecycles,
  redisPublishes,
  redisReconnects,
} from './metrics.js';
import {getMigrationStatus} from './migrations.js';
import {prepareDatabase} from './migrations-startup.js';
import {operationalError} from './observability.js';
import {
  POSTGRES_FENCE_CLOSE_CODE,
  POSTGRES_FENCE_CLOSE_REASON,
  createPostgresHealthMonitor,
  type PostgresHealth,
} from './postgres-health.js';
import {createAuthVerifierProbe} from './auth-readiness.js';
import {createReadiness} from './readiness.js';
import {buildRedisConfig} from './redis-extension.js';
import {createHeartbeatTransport} from './redis-heartbeat-transport.js';
import {startRoomReconciliation} from './room-reconciliation.js';
import {
  createRedisHeartbeat,
  fenceCollaborationConnections,
} from './redis-health.js';
import {
  closeRemainingConnections,
  createShutdown,
} from './shutdown.js';
import {startWsHealthServer} from './ws-health.js';
import {verifiedTombstoneLedgerHead, privacyHmac} from './tree/activity-store.js';
import {readLifecycleDays, retentionPurgeAuthorized} from './tree/lifecycle.js';
import {
  ensureBuiltInTreeTemplates,
  verifyDefaultTreeTemplate,
} from './templates/default-tree.js';

// The heartbeat fence cadence. The instance echoes its own heartbeat every
// 2s and trips after 3 silent intervals (6s) — inside the 8s window the HA
// proof allows a blackholed subscription to fail /ws/ready.
const REDIS_HEARTBEAT_INTERVAL_MS = 2000;
const REDIS_HEARTBEAT_MISSES = 3;
const REDIS_HEARTBEAT_ERROR = 'redis heartbeat missed';
// While the fence is unhealthy it rebuilds its pub/sub pair at most this
// often: a partition can leave the old connections established-but-dead
// (they never error on their own), so recovery must not depend on them.
// Fresh clients carry their own retry backoff, which this cadence resets
// — deliberately, and modestly: ~2 reconnect attempts per second worst
// case during an outage, vs. a 15-minute kernel retransmit budget.
const REDIS_HEARTBEAT_RECYCLE_MS = 30_000;
// The Postgres health monitor probes on its own bounded client (never the
// shared pool — a pooled probe hangs on dead-but-open connections) every
// 2s, fences collaboration after 2 consecutive failures (~4-6s detection
// bound), and re-admits after 1 success.
const POSTGRES_PROBE_INTERVAL_MS = 2000;
const POSTGRES_PROBE_MISSES = 2;
const POSTGRES_PROBE_RECOVERIES = 1;
const POSTGRES_PROBE_TIMEOUT_MS = 2000;
// 1013 (Try Again Later): the client reconnects — on another instance, or
// back here once the subscription has recovered and readiness re-admits it.
const REDIS_FENCE_CLOSE_CODE = 1013;

export async function main(): Promise<void> {
  // Fail closed before accepting traffic if the configured key provider or
  // object storage is invalid (for example local providers in production).
  assertEncryptionConfigured();
  await assertAuthVerifierConfigured();
  // Production requires a canonical, stable 32-byte base64url privacy key;
  // development derives only from the existing local development key.
  privacyHmac('tree-privacy-startup-check');
  await assertStorageConfigured();
  await prepareDatabase({
    allowPending: env.ALLOW_PENDING_MIGRATIONS,
    autoMigrate: env.AUTO_MIGRATE,
    connectionString: env.DATABASE_URL,
    logger: (message) => console.log(message),
  });

  // Publish the built-in schema-1 tree templates (the configured-default
  // fallback and the owner-only legacy-migration target) deployment-scoped,
  // idempotently, after migrations and before any creation or migration
  // traffic can name them. An existing row whose hash differs from the
  // built-in fails startup instead of being silently replaced.
  await ensureBuiltInTreeTemplates();
  console.log('Tree templates: built-in defaults published');

  const history = new HistoryRecorder({storeRevision: storeCollaborationHistoryRevision});

  const instance = createInstanceState({
    id: env.INSTANCE_ID,
    dc: env.INSTANCE_DC,
  });

  // The collaboration server handle is assigned by the startup order
  // below; the fence callbacks reach it through this holder so a fence
  // that fires before `listen()` resolves can never touch a TDZ binding.
  const collabRef: {current: Awaited<ReturnType<typeof startCollaborationServer>> | null} = {
    current: null,
  };

  /** Fences every live collaboration socket; a no-op before listen(). */
  const fenceCollaboration = (reason: string): number => {
    const hocuspocus = collabRef.current?.hocuspocus;
    if (hocuspocus === undefined) {
      return 0;
    }
    return fenceCollaborationConnections(
      hocuspocus,
      REDIS_FENCE_CLOSE_CODE,
      reason,
    );
  };

  // Fence-recovery room reconciliation (partition-drill remediation).
  // A room can SURVIVE a fence trip in memory: the trip closes every
  // socket, but the room then unloads through a path that runs one
  // final debounced store first — and when the trip coincides with a
  // dependency outage (the partition shape: Postgres unreachable on
  // the minority side) that store FAILS and Hocuspocus deliberately
  // keeps the room ("document stays in memory to avoid data loss").
  // Such a room missed every Redis publish of the outage window, and
  // the extension's own resync only fires when ITS clients observe a
  // reconnect — which a silently blackholed partition never produces —
  // so after the heal the instance would serve the surviving room's
  // stale state (observed live: the healed minority served markers 1-3
  // instead of 1-4, racing the extension's resync).
  //
  // Every fence recovery therefore reconciles by RELOAD: flush each
  // surviving room through the merge-guarded store (unsaved state is
  // persisted, nothing regresses), then unload it — the next connection
  // loads current truth from Postgres. The admission gate and /ws/ready
  // stay closed while a pass is in flight, which removes the race
  // entirely: no client can ever be served a room that survived the
  // fence. A room whose flush fails is KEPT (never destroyed) and
  // retried on the next recovery transition.
  let roomReconciliationPasses = 0;
  const runRoomReconciliationAtFenceRecovery = (): void => {
    roomReconciliationPasses += 1;
    void (async () => {
      try {
        const hocuspocus = collabRef.current?.hocuspocus;
        if (hocuspocus === undefined) {
          return;
        }
        // A client that slipped in between the gate re-admitting and
        // this pass may have left a pending debounced store: run it
        // through the normal path first.
        hocuspocus.flushPendingStores();
        const result = await reconcileRoomsAtFenceRecovery({
          loadedRooms: () =>
            [...hocuspocus.documents.entries()].map(
              ([documentId, document]) => ({
                documentId,
                flush: async () => {
                  // Kick any client that slipped in; it resyncs into the
                  // fresh room this pass is about to make possible.
                  hocuspocus.closeConnections(documentId);
                  await storeDocumentRevision({
                    documentId,
                    state: Y.encodeStateAsUpdate(document),
                    instanceId: instance.id,
                  });
                },
                unload: () => hocuspocus.unloadDocument(document),
              }),
            ),
        });
        if (result.evicted.length > 0 || result.kept.length > 0) {
          operationalError('RoomReconciliationFailed','hocuspocus:update');
        }
      } catch {
        operationalError('RoomReconciliationFailed','hocuspocus:update');
      } finally {
        roomReconciliationPasses -= 1;
      }
    })();
  };

  const markRedisDependency = (ok: boolean): void => {
    instance.dependencies.redis = {
      ok,
      checkedAt: Date.now(),
      ...(ok ? {} : {error: REDIS_HEARTBEAT_ERROR}),
    };
    dependencyUp.set({dependency: 'redis'}, ok ? 1 : 0);
  };

  const markPostgresDependency = (ok: boolean, error?: string): void => {
    instance.dependencies.postgres = {
      ok,
      checkedAt: Date.now(),
      ...(ok || error === undefined ? {} : {error}),
    };
    dependencyUp.set({dependency: 'postgres'}, ok ? 1 : 0);
  };

  // Application-level Redis heartbeat fence. A socket that answers PING can
  // still blackhole the document subscription, so the instance proves
  // delivery by echoing its own heartbeat through a dedicated pub/sub pair
  // (never the extension's private clients) and fences collaboration once
  // the echo stops arriving. The heartbeat starts UNHEALTHY: until the
  // first echo, the gate below rejects every new connection and readiness
  // stays false. The pair is a managed transport: while the fence is down
  // it is recycled on a bounded cadence, because a partition can leave the
  // old connections established-but-dead (they never error on their own —
  // the recovery would otherwise wait on the kernel's retransmit budget
  // or a process restart).
  const heartbeatRedisConfig = buildRedisConfig(env);
  const connectHeartbeatClient = () =>
    heartbeatRedisConfig.redis
      ? heartbeatRedisConfig.redis.duplicate()
      : new RedisClient({
          host: heartbeatRedisConfig.host,
          port: heartbeatRedisConfig.port,
          ...heartbeatRedisConfig.options,
        });
  const heartbeatTransport = createHeartbeatTransport({
    connectClient: connectHeartbeatClient,
    // The fence's transport health is exactly these two clients: every
    // reconnect attempt they make is the earliest signal that document
    // fan-out is degrading.
    onReconnect: (role) => redisReconnects.inc({client: role}),
  });

  // Heartbeat publishes double as the Redis transport probe: their
  // duration and outcome are the publish-side metrics for the fan-out
  // path the fence depends on.
  const publishHeartbeat = (channel: string, payload: string) => {
    const done = metrics.redisPublishSeconds.startTimer();
    return heartbeatTransport.publish(channel, payload).then(
      (receivers) => {
        done();
        redisPublishes.inc({outcome: 'delivered'});
        return receivers;
      },
      (error: unknown) => {
        done();
        redisPublishes.inc({outcome: 'error'});
        throw error;
      },
    );
  };

  // Transition flag for the fence log lines: onUnhealthy re-fires on every
  // silent tick while unhealthy (so stragglers are re-fenced), but the
  // operator-facing log fires once per transition.
  let redisReportedHealthy = false;
  const heartbeat = createRedisHeartbeat({
    instanceId: instance.id,
    publish: publishHeartbeat,
    subscribe: (channel, onMessage) =>
      heartbeatTransport.subscribe(channel, onMessage),
    recycleTransport: async () => {
      redisHeartbeatRecycles.inc();
      await heartbeatTransport.recycle();
    },
    recycleIntervalMs: REDIS_HEARTBEAT_RECYCLE_MS,
    intervalMs: REDIS_HEARTBEAT_INTERVAL_MS,
    misses: REDIS_HEARTBEAT_MISSES,
    onUnhealthy: () => {
      markRedisDependency(false);
      // The subscription cannot fan updates out, so open rooms would serve
      // stale state. The fence closes every connection (library cleanup
      // hooks plus the raw 1013 close frame on each distinct socket, so
      // clients genuinely reconnect instead of lingering) and re-fires on
      // every silent tick, so a connection that slipped in during the
      // window is fenced on the next tick.
      fenceCollaboration(REDIS_HEARTBEAT_ERROR);
      if (redisReportedHealthy) {
        redisReportedHealthy = false;
        operationalError('RedisHealthFailed');
      }
    },
    onRecovered: () => {
      markRedisDependency(true);
      if (!redisReportedHealthy) {
        redisReportedHealthy = true;
        console.log(
          'Redis heartbeat: subscription recovered — readiness re-admits the instance',
        );
      }
      // The subscription is proven again: reconcile any room that
      // survived the outage in memory before the gate re-admits.
      runRoomReconciliationAtFenceRecovery();
    },
  });

  // Background Postgres health monitor: readiness polling alone leaves
  // existing sockets editing state no snapshot can commit, so the monitor
  // fences collaboration the moment Postgres stops answering. It probes on
  // its own bounded client — never the shared pool — so an outage is
  // detected in ~4-6s instead of hanging on dead pooled connections, and
  // it starts UNHEALTHY until the first successful probe.
  const postgresMonitor: PostgresHealth = createPostgresHealthMonitor({
    connectionString: env.DATABASE_URL,
    intervalMs: POSTGRES_PROBE_INTERVAL_MS,
    misses: POSTGRES_PROBE_MISSES,
    recoveries: POSTGRES_PROBE_RECOVERIES,
    probeTimeoutMs: POSTGRES_PROBE_TIMEOUT_MS,
    onUnhealthy: () => {
      markPostgresDependency(false, POSTGRES_FENCE_CLOSE_REASON);
      fenceCollaboration(POSTGRES_FENCE_CLOSE_REASON);
      operationalError('PostgresHealthFailed');
    },
    onRecovered: () => {
      markPostgresDependency(true);
      // Postgres answers again: persist and reload any room whose
      // unload store failed during the outage (its unsaved state was
      // kept in memory — this is the moment it can be flushed).
      runRoomReconciliationAtFenceRecovery();
    },
  });
  markRedisDependency(heartbeat.isHealthy());
  markPostgresDependency(postgresMonitor.isHealthy());

  // No new collaboration connection may be admitted while any fence is
  // down or the instance drains. Readiness pulls the instance out of the
  // ingress pools; the gate rejects whatever still dials the listener.
  const gate: CollaborationGate = {
    admit() {
      if (instance.draining) {
        return {ok: false, reason: 'instance is draining'};
      }
      if (!postgresMonitor.isHealthy()) {
        return {ok: false, reason: POSTGRES_FENCE_CLOSE_REASON};
      }
      if (!heartbeat.isHealthy()) {
        return {ok: false, reason: REDIS_HEARTBEAT_ERROR};
      }
      if (roomReconciliationPasses > 0) {
        return {ok: false, reason: 'fence recovery: reconciling rooms'};
      }
      return {ok: true};
    },
  };

  // The fences are armed BEFORE the collaboration listener opens: the
  // heartbeat has not proven delivery and Postgres has not answered a
  // probe yet, so the gate rejects every connection until both have —
  // no socket can be admitted ahead of the fences even though the
  // listener itself opens first.
  heartbeat.start();
  postgresMonitor.start();
  const collab = await startCollaborationServer(history, {gate});
  collabRef.current = collab;

  // Document lifecycle fan-out over Postgres LISTEN/NOTIFY: a delete or
  // key rotation committed on ANY instance must invalidate the DEK cache
  // and evict the live room on every instance. A live room already holds
  // decrypted state, so clearing the cache alone would leave it serving
  // and accepting edits. The dedicated listener connection is not the
  // collaboration Redis, so deletion keeps working while Redis is down.
  //
  // Lost notifications have two live-room backstops: on every listener
  // RECONNECTION all loaded rooms are evicted (any number of events may
  // have been missed while the subscription was down), and a periodic
  // room-generation sweep evicts rooms whose document row is gone or
  // whose key version no longer matches the cached DEK — the same 60 s
  // bound the DEK TTL already accepts. Both fire the 1013 close so
  // clients reconnect against current truth.
  documentLifecycleListenerUp.set(0);
  const reconciliation = startRoomReconciliation({
    // The DEK TTL: the staleness bound the design already accepts.
    intervalMs: 60_000,
    loadedRooms: () => [...collab.hocuspocus.documents.keys()],
    closeRoom: (documentId) => {
      collab.hocuspocus.closeConnections(documentId);
    },
  });
  const documentEvents = await startDocumentEventBridge({
    connectionString: env.DATABASE_URL,
    onEvent: (event) => {
      clearDocumentKeyCache(event.documentId);
      collab.hocuspocus.closeConnections(event.documentId);
    },
    onReconnect: () => {
      fenceCollaboration(
        'lifecycle listener reconnected — possible missed notifications',
      );
      operationalError('DocumentListenerFailed');
      // The sweep runs immediately after the eviction wave so any room
      // that somehow survived is generation-checked at once.
      void reconciliation.sweepNow().catch(() => undefined);
    },
    onStateChange: (up) => {
      documentLifecycleListenerUp.set(up ? 1 : 0);
    },
  });

  const treeBus = new PostgresTreeEventBus({
    connectionString: env.DATABASE_URL,
    onReconnect: () => {
      console.log('tree events: wake-up channel reconnected; reconciling durably');
      // A listener reconnect may have missed wake-ups; replay from the
      // durable event table and re-fence changed rooms before admission.
      void Promise.all([treeHub.catchUp(), collab.treeRooms.reconcileNow()]).catch(() => undefined);
    },
    onStateChange: (up) => {
      console.log(`tree events: wake-up channel ${up ? 'up' : 'down'}; ${up ? 'reconciling' : 'rooms fenced'}`);
      if (!up) collab.treeRooms.setBusHealthy(false);
      else void collab.treeRooms.reconcileNow().catch((error: unknown) => {
        operationalError('TreeReconciliationFailed','/api/events');
      });
    },
  });
  const treeHub = createTreeEventHub({
    bus: treeBus,
    loadEvents: loadTreeEvents,
    loadSnapshot: loadFilteredTree,
    loadHeadEventSeq: loadTreeEventHead,
    isPinnedTree,
    loadRetentionFloor: loadTreeEventFloor,
    authorizeDocument: async ({documentId, access}) => {
      const location = await getDocumentLocation(documentId);
      if (location === null) {
        return false;
      }
      try {
        assertClaimsAccess(access, location, 'read');
        await authorizeCurrentTreeContent({
          claims: access,
          documentId,
          location,
          capability: 'read',
        });
        return true;
      } catch {
        return false;
      }
    },
  });
  treeBus.subscribe((notification) => {
    if (notification.invalidateRooms === false) return;
    void collab.treeRooms.invalidateTree(notification.documentId, notification.eventSeq).catch(() => {
      // Failure is fail-closed: the invalidator pauses admission until sweep.
    });
  });
  await treeHub.start();
  const contentEvents = new PostgresContentChangeListener({
    connectionString: env.DATABASE_URL,
    onStateChange: (up) => {
      console.log(`content events: wake-up channel ${up ? 'up' : 'down'}`);
    },
  });
  await contentEvents.start();
  // Comment change wake-ups fan out on their own dedicated LISTEN
  // connection, mirroring the content listener: one parked pg.Client —
  // never a pooled one — reconnected with backoff, feeding the per-document
  // subscribers the SSE route serves.
  const commentEvents = new PostgresCommentEventListener({
    connectionString: env.DATABASE_URL,
    onError: () => {
      operationalError(
        'CommentEventListenerFailed',
        '/api/documents/:id/comments/events',
      );
    },
  });
  await commentEvents.start();
  const contentInvalidationSweeper = setInterval(() => {
    void sweepContentInvalidations({bus: treeBus}).catch(() => {
      operationalError('TreePublishFailed', '/api/documents/:id/tree');
    });
  }, 1_000);
  contentInvalidationSweeper.unref();

  let app: ReturnType<typeof createApi> | null = null;
  const readiness = createReadiness({
    instance,
    // The monitor IS the live probe (a bounded dedicated client); readiness
    // reads its state so an outage answers immediately instead of hanging
    // on dead pooled connections.
    postgres: async () => postgresMonitor.isHealthy(),
    databaseRoles: hasRestrictedRuntimeDatabaseRole,
    authVerifier: createAuthVerifierProbe({
      jwksUrl: env.AUTH_JWKS_URL,
      publicKeyFile: env.AUTH_PUBLIC_KEY_FILE,
    }),
    migrations: async () => {
      const status = await getMigrationStatus({
        connectionString: env.DATABASE_URL,
      });
      return status.pending.length === 0 && status.drifted.length === 0;
    },
    tombstoneLedger: verifiedTombstoneLedgerHead,
    retentionPurgeSignedOff: () => retentionPurgeAuthorized(process.env, readLifecycleDays(process.env)),
    // The heartbeat is the real Redis subscription probe: readiness follows
    // the fence, and the dependency record is kept in sync (the transition
    // log lives in onRecovered, so a never-polled instance still logs it).
    // WebSocket readiness also waits out any fence-recovery room pass: a
    // room that survived the fence is stale until reconciled by reload,
    // and reporting ready first would let the ingress admit clients into
    // exactly that room.
    redis: async () => {
      const healthy =
        heartbeat.isHealthy() && roomReconciliationPasses === 0;
      markRedisDependency(heartbeat.isHealthy());
      return healthy;
    },
    // Fail closed: a missing, deprecated, wrong-kind, or hash-mismatched
    // configured default keeps the instance out of the ingress pools
    // instead of falling back to latest or the built-in.
    defaultTreeTemplate: async () => {
      await verifyDefaultTreeTemplate({ref: env.defaultTreeTemplate});
      return true;
    },
    treeAuthorizerCoverage: async () => {
      if (app === null) throw new Error('TreeAuthorizerCoverageIncomplete');
      assertTreeAuthorizerCoverage([
        ...actualTreeRouteCoverage(app),
        ...hocuspocusTreeCoverage(collab.configuration),
      ]);
      await assertHocuspocusHookBehavior(collab.configuration);
      return true;
    },
  });
  app = createApi(collab.hocuspocus, history, {
    readiness,
    instance,
    treeBus,
    treeHub,
    contentEvents,
    commentEvents,
  });
  const httpServer: HttpServer = app.listen(env.API_PORT, env.API_BIND_HOST, () => {
    console.log(`API        http://localhost:${env.API_PORT}`);
    console.log(`Hocuspocus ws://localhost:${env.COLLAB_PORT}`);
  });
  const wsHealthServer = await startWsHealthServer({
    port: env.WS_HEALTH_PORT,
    readiness,
  });
  console.log(`WS health  http://localhost:${env.WS_HEALTH_PORT}`);

  // Sweep abandoned FlowDoc import staging rows: once at startup, then on
  // an unref'd interval. A sweep failure is logged, never fatal.
  const stopImportJanitor = startFlowdocImportJanitor();

  // Graceful drain and shutdown: readiness fails first, the ingress has
  // DRAIN_DELAY_MS to remove the instance, then the listeners close, the
  // pending stores flush, and collaboration tears down — the whole
  // envelope bounded by SHUTDOWN_TIMEOUT_MS, inside the orchestrator's
  // kill timeout. The sequence lives in shutdown.ts; the steps only this
  // wiring owns (the lifecycle listener, the heartbeat fence, and its
  // Redis pair) are composed into the injected dependencies so they run
  // at the same points the previous ad-hoc handler ran them.
  const shutdown = createShutdown({
    instance,
    // Stop the lifecycle listener and the reconciliation sweep as the
    // teardown begins, before the API listener closes: no eviction event
    // or sweep may run while the servers below are tearing down.
    httpServer: {
      close: (callback) => {
        clearInterval(contentInvalidationSweeper);
        void documentEvents
          .stop()
          .catch(() => undefined)
          .then(() => treeHub.stop().catch(() => undefined))
          .then(() => {
            reconciliation.stop();
            httpServer.close(callback);
          });
      },
    },
    wsHealthServer,
    hocuspocus: {
      flushPendingStores: () => collab.hocuspocus.flushPendingStores(),
      // The deployment contract mandates close code 1012 (service
      // restart) with a reconnect hint. Hocuspocus's own
      // closeConnections() cannot send it: it passes its private 4205
      // "Reset Connection" event, and Connection.close discards the code
      // without ever closing the raw socket. closeRemainingConnections
      // keeps the protocol close for library cleanup and puts the real
      // 1012 frame on every distinct raw socket.
      closeConnections: () => {
        closeRemainingConnections(collab.hocuspocus);
      },
      // Stop the fences before the collaboration server dies, so a trip
      // during teardown cannot re-close the sockets the sequence just
      // closed. The heartbeat's pub/sub pair is force-disconnected: a
      // blackholed Redis would make a graceful QUIT hang the shutdown.
      // The Postgres monitor stops its probe loop and ends its dedicated
      // client the same way.
      destroy: async () => {
        await heartbeat.stop();
        await postgresMonitor.stop();
        heartbeatTransport.close();
        await contentEvents.stop();
        await commentEvents.stop();
        await collab.server.destroy();
      },
    },
    history,
    pool,
    delayMs: env.DRAIN_DELAY_MS,
    timeoutMs: env.SHUTDOWN_TIMEOUT_MS,
    exit: (code) => {
      process.exit(code);
    },
  });

  const handleSignal = (signal: string): void => {
    // The import janitor owns no connections, but its sweeps ride the
    // pool — stop it before any teardown step can end the pool.
    // Idempotent, so a second signal is harmless.
    stopImportJanitor();
    void shutdown(signal);
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    operationalError('InternalError');
    process.exit(1);
  });
}
