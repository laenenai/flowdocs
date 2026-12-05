import {pathToFileURL} from 'node:url';

import type {Server as HttpServer} from 'node:http';

import {createApi} from './api.js';
import {assertStorageConfigured} from './assets.js';
import {startCollaborationServer} from './collab.js';
import {assertEncryptionConfigured} from './crypto.js';
import {pool} from './db.js';
import {env} from './env.js';
import {startFlowdocImportJanitor} from './flowdoc/import-service.js';
import {HistoryRecorder} from './history.js';
import {prepareDatabase} from './migrations-startup.js';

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

  const history = new HistoryRecorder();
  const collab = await startCollaborationServer(history);
  const app = createApi(collab.hocuspocus, history);
  const httpServer: HttpServer = app.listen(env.API_PORT, () => {
    console.log(`API        http://localhost:${env.API_PORT}`);
    console.log(`Hocuspocus ws://localhost:${env.COLLAB_PORT}`);
  });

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
