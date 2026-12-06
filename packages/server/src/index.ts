import {pathToFileURL} from 'node:url';

import type {Server as HttpServer} from 'node:http';

import {Redis as RedisClient} from 'ioredis';

import {createApi} from './api.js';
import {assertStorageConfigured} from './assets.js';
import {startCollaborationServer} from './collab.js';
import {
  assertEncryptionConfigured,
  clearDocumentKeyCache,
} from './crypto.js';
import {pool} from './db.js';
import {startDocumentEventBridge} from './document-events.js';
import {storeDocumentRevision} from './document-persistence.js';
import {env} from './env.js';
import {startFlowdocImportJanitor} from './flowdoc/import-service.js';
import {HistoryRecorder} from './history.js';
import {createInstanceState} from './instance.js';
import {metrics, redisPublishes, redisReconnects} from './metrics.js';
import {getMigrationStatus} from './migrations.js';
import {prepareDatabase} from './migrations-startup.js';
import {createReadiness} from './readiness.js';
import {buildRedisConfig} from './redis-extension.js';
import {
  createRedisHeartbeat,
  fenceCollaborationConnections,
} from './redis-health.js';
import {
  closeRemainingConnections,
  createShutdown,
} from './shutdown.js';
import {startWsHealthServer} from './ws-health.js';

// The heartbeat fence cadence. The instance echoes its own heartbeat every
// 2s and trips after 3 silent intervals (6s) — inside the 8s window the HA
// proof allows a blackholed subscription to fail /ws/ready.
const REDIS_HEARTBEAT_INTERVAL_MS = 2000;
const REDIS_HEARTBEAT_MISSES = 3;
const REDIS_HEARTBEAT_ERROR = 'redis heartbeat missed';
// 1013 (Try Again Later): the client reconnects — on another instance, or
// back here once the subscription has recovered and readiness re-admits it.
const REDIS_FENCE_CLOSE_CODE = 1013;

export async function main(): Promise<void> {
  // Fail closed before accepting traffic if the configured key provider or
  // object storage is invalid (for example local providers in production).
  assertEncryptionConfigured();
  await assertStorageConfigured();
  await prepareDatabase({
    allowPending: env.ALLOW_PENDING_MIGRATIONS,
    autoMigrate: env.AUTO_MIGRATE,
    connectionString: env.DATABASE_URL,
    logger: (message) => console.log(message),
  });

  const history = new HistoryRecorder({storeRevision: storeDocumentRevision});
  const collab = await startCollaborationServer(history);
  const instance = createInstanceState({
    id: env.INSTANCE_ID,
    dc: env.INSTANCE_DC,
  });

  // Application-level Redis heartbeat fence. A socket that answers PING can
  // still blackhole the document subscription, so the instance proves
  // delivery by echoing its own heartbeat through a dedicated pub/sub pair
  // (never the extension's private clients) and fences collaboration once
  // the echo stops arriving.
  const heartbeatRedisConfig = buildRedisConfig(env);
  const connectHeartbeatClient = () =>
    heartbeatRedisConfig.redis
      ? heartbeatRedisConfig.redis.duplicate()
      : new RedisClient({
          host: heartbeatRedisConfig.host,
          port: heartbeatRedisConfig.port,
          ...heartbeatRedisConfig.options,
        });
  const redisPublisher = connectHeartbeatClient();
  const redisSubscriber = connectHeartbeatClient();

  // The fence's transport health is exactly these two clients: every
  // reconnect attempt they make is the earliest signal that document
  // fan-out is degrading.
  redisPublisher.on('reconnecting', () =>
    redisReconnects.inc({client: 'heartbeat-publisher'}),
  );
  redisSubscriber.on('reconnecting', () =>
    redisReconnects.inc({client: 'heartbeat-subscriber'}),
  );

  // Heartbeat publishes double as the Redis transport probe: their
  // duration and outcome are the publish-side metrics for the fan-out
  // path the fence depends on.
  const publishHeartbeat = (channel: string, payload: string) => {
    const done = metrics.redisPublishSeconds.startTimer();
    return redisPublisher.publish(channel, payload).then(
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

  let redisReportedHealthy = true;
  const markRedisDependency = (ok: boolean): void => {
    instance.dependencies.redis = {
      ok,
      checkedAt: Date.now(),
      ...(ok ? {} : {error: REDIS_HEARTBEAT_ERROR}),
    };
  };

  const heartbeat = createRedisHeartbeat({
    instanceId: instance.id,
    publish: publishHeartbeat,
    subscribe: async (channel, onMessage) => {
      redisSubscriber.on('message', (received, payload) => {
        if (received === channel) {
          onMessage(payload);
        }
      });
      await redisSubscriber.subscribe(channel);
    },
    intervalMs: REDIS_HEARTBEAT_INTERVAL_MS,
    misses: REDIS_HEARTBEAT_MISSES,
    onUnhealthy: () => {
      redisReportedHealthy = false;
      markRedisDependency(false);
      // The subscription cannot fan updates out, so open rooms would serve
      // stale state. The fence closes every connection (library cleanup
      // hooks plus the raw 1013 close frame on each distinct socket, so
      // clients genuinely reconnect instead of lingering).
      const closed = fenceCollaborationConnections(
        collab.hocuspocus,
        REDIS_FENCE_CLOSE_CODE,
        REDIS_HEARTBEAT_ERROR,
      );
      console.error(
        `Redis heartbeat: ${REDIS_HEARTBEAT_MISSES} missed — redis unhealthy, readiness off, closed ${closed} collaboration socket(s) with 1013`,
      );
    },
  });
  heartbeat.start();

  // Document lifecycle fan-out over Postgres LISTEN/NOTIFY: a delete or
  // key rotation committed on ANY instance must invalidate the DEK cache
  // and evict the live room on every instance. A live room already holds
  // decrypted state, so clearing the cache alone would leave it serving
  // and accepting edits. The dedicated listener connection is not the
  // collaboration Redis, so deletion keeps working while Redis is down.
  const documentEvents = await startDocumentEventBridge({
    connectionString: env.DATABASE_URL,
    onEvent: (event) => {
      clearDocumentKeyCache(event.documentId);
      collab.hocuspocus.closeConnections(event.documentId);
    },
  });

  const readiness = createReadiness({
    instance,
    postgres: async () => {
      await pool.query('SELECT 1');
      return true;
    },
    migrations: async () => {
      const status = await getMigrationStatus({
        connectionString: env.DATABASE_URL,
      });
      return status.pending.length === 0 && status.drifted.length === 0;
    },
    // The heartbeat is the real Redis subscription probe: readiness follows
    // the fence, and the dependency record is kept in sync — recovery sets
    // it back to true here.
    redis: async () => {
      const healthy = heartbeat.isHealthy();
      markRedisDependency(healthy);
      if (healthy && !redisReportedHealthy) {
        console.log(
          'Redis heartbeat: subscription recovered — readiness re-admits the instance',
        );
      }
      redisReportedHealthy = healthy;
      return healthy;
    },
  });
  const app = createApi(collab.hocuspocus, history, {readiness, instance});
  const httpServer: HttpServer = app.listen(env.API_PORT, () => {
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
    // Stop the lifecycle listener as the teardown begins, before the API
    // listener closes: no eviction event may arrive while the servers
    // below are tearing down.
    httpServer: {
      close: (callback) => {
        void documentEvents
          .stop()
          .catch(() => undefined)
          .then(() => {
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
      // Stop the fence before the collaboration server dies, so a trip
      // during teardown cannot re-close the sockets the sequence just
      // closed. disconnect() force-closes the pub/sub pair: a blackholed
      // Redis would make a graceful QUIT hang the shutdown.
      destroy: async () => {
        await heartbeat.stop();
        redisPublisher.disconnect();
        redisSubscriber.disconnect();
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
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
