import pg from 'pg';

import {env} from './env.js';

const {Pool} = pg;

/**
 * Shared Postgres pool. Kept separate from db.ts so the crypto layer can
 * resolve document keys without importing the data-access module and creating
 * an import cycle.
 */
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
});

// pg-pool re-emits errors for IDLE clients on the pool object, and Node
// treats an 'error' event with no listener as fatal. Without this
// handler a Postgres shutdown — e.g. Patroni terminating the primary's
// connections mid-failover with FATAL 57P01, found live by the Task 16
// postgres-failover chaos mode — exits the whole process: every room,
// the dev signing keypair, and every open socket are lost, and recovery
// is left to the container restart policy. A database failover must
// fail closed in-process instead: pg-pool discards the dead client
// itself, the error is logged, and the next checkout opens a fresh
// connection (through the load balancer to the promoted primary).
pool.on('error', (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Postgres pool connection error (client discarded; continuing): ${message}`);
});
