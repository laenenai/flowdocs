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
import {getMigrationStatus} from './migrations.js';
import {prepareDatabase} from './migrations-startup.js';
import {createReadiness} from './readiness.js';
import {buildRedisConfig} from './redis-extension.js';
import {
  createRedisHeartbeat,
  fenceCollaborationConnections,
} from './redis-health.js';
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
    publish: (channel, payload) => redisPublisher.publish(channel, payload),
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

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`\n${signal}: shutting down…`);

    stopImportJanitor();
    // Stop the lifecycle listener first: no eviction event should arrive
    // while the servers below are tearing down.
    await documentEvents.stop();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await new Promise<void>((resolve) =>
      wsHealthServer.close(() => resolve()),
    );
    // Stop the fence before tearing down the collaboration server, so a
    // trip during shutdown cannot close the sockets destroy() closes next.
    // disconnect() force-closes the pair: a blackholed Redis would make a
    // graceful QUIT hang the shutdown.
    await heartbeat.stop();
    redisPublisher.disconnect();
    redisSubscriber.disconnect();
    await collab.server.destroy();
    await history.flushAll();
    await pool.end();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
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
