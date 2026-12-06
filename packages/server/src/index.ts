import {pathToFileURL} from 'node:url';

import type {Server as HttpServer} from 'node:http';

import {createApi} from './api.js';
import {assertStorageConfigured} from './assets.js';
import {startCollaborationServer} from './collab.js';
import {assertEncryptionConfigured} from './crypto.js';
import {pool} from './db.js';
import {storeDocumentRevision} from './document-persistence.js';
import {env} from './env.js';
import {startFlowdocImportJanitor} from './flowdoc/import-service.js';
import {HistoryRecorder} from './history.js';
import {createInstanceState} from './instance.js';
import {getMigrationStatus} from './migrations.js';
import {prepareDatabase} from './migrations-startup.js';
import {createReadiness} from './readiness.js';
import {startWsHealthServer} from './ws-health.js';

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
    // TODO(task-8): replace with the real Redis subscription probe.
    redis: async () => false,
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
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await new Promise<void>((resolve) =>
      wsHealthServer.close(() => resolve()),
    );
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
