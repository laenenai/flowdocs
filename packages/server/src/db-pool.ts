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
