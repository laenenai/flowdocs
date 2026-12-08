import {pool} from '../db-pool.js';
import {HttpError} from '../types.js';
import type {Queryable} from './tree-db.js';

export class TreeMigrationRequired extends HttpError {
  readonly retryAfter = 30 as const;

  constructor() {
    super(503, 'Tree migration is required; retry after 30 seconds', 'TreeMigrationRequired');
    this.name = 'TreeMigrationRequired';
  }
}

export class TreeMigrationUnrepresentable extends HttpError {
  constructor() {
    super(503, 'Tree migration requires explicit service repair; retry is not guaranteed', 'TreeMigrationUnrepresentable');
    this.name = 'TreeMigrationUnrepresentable';
  }
}

export function setTreeMigrationErrorHeaders(
  error: unknown,
  setHeader: (name: string, value: string) => void,
): void {
  if (error instanceof TreeMigrationRequired) setHeader('Retry-After', String(error.retryAfter));
}

/** No tree and a genuine pre-cutover null row remain available; every ambiguous state closes. */
export async function assertTreeMigrationReady(
  documentId: string,
  db: Queryable = pool,
): Promise<void> {
  let result;
  try {
    result = await db.query<{
      migration_state: string | null;
      template_id: string | null;
    }>(
      `SELECT migration_state, template_id
         FROM document_trees
        WHERE document_id = $1`,
      [documentId],
    );
  } catch (error) {
    if ((error as {code?: string}).code === '42P01') return;
    throw error;
  }
  const row = result.rows[0];
  if (row === undefined) return;
  if (row.migration_state === null && row.template_id === null) return;
  if (row.migration_state === 'complete' && row.template_id !== null) return;
  if (row.migration_state === 'unrepresentable') throw new TreeMigrationUnrepresentable();
  throw new TreeMigrationRequired();
}
