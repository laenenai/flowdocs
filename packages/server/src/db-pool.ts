import pg from 'pg';

import {env} from './env.js';
import {operationalError} from './observability.js';

const {Pool} = pg;

/**
 * Shared Postgres pool. Kept separate from db.ts so the crypto layer can
 * resolve document keys without importing the data-access module and creating
 * an import cycle.
 */
export const pool = new Pool({
  connectionString: env.FLOWDOC_RUNTIME_DATABASE_URL,
  max: env.DB_POOL_MAX,
});

/** Controlled approval/destruction only; the API pool never needs this role. */
export const retentionPool = new Pool({
  connectionString: env.FLOWDOC_RETENTION_DATABASE_URL,
  max: Math.max(1,Math.min(4,env.DB_POOL_MAX)),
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
pool.on('error', () => {
  operationalError('RuntimeDatabaseDisconnected');
});
retentionPool.on('error', () => {
  operationalError('RetentionDatabaseDisconnected');
});

export async function hasRestrictedRuntimeDatabaseRole(): Promise<boolean> {
  if (env.NODE_ENV !== 'production') return true;
  if (!env.FLOWDOC_DATABASE_ROLE_CONFIG_COMPLETE) return false;
  const result = await pool.query<{runtime: boolean;retention: boolean}>(
    `SELECT pg_has_role(session_user,'flowdoc_tree_runtime','MEMBER') AS runtime,
      pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') AS retention`,
  );
  return result.rows[0]?.runtime === true && result.rows[0]?.retention === false;
}

export async function assertRetentionDatabaseRole(): Promise<void> {
  if (env.NODE_ENV !== 'production') return;
  if (!env.FLOWDOC_DATABASE_ROLE_CONFIG_COMPLETE) throw new Error('Restricted retention database role is not configured');
  const result = await retentionPool.query<{runtime: boolean;retention: boolean}>(
    `SELECT pg_has_role(session_user,'flowdoc_tree_runtime','MEMBER') AS runtime,
      pg_has_role(session_user,'flowdoc_tree_retention','MEMBER') AS retention`,
  );
  if (result.rows[0]?.retention !== true || result.rows[0]?.runtime !== false) {
    throw new Error('Retention worker requires the restricted retention role only');
  }
}
