import {
  getMigrationStatus,
  runMigrations,
  type MigrationLogger,
} from './migrations.js';

export type PrepareDatabaseOptions = {
  autoMigrate: boolean;
  allowPending: boolean;
  connectionString: string;
  migrationsDir?: string;
  schema?: string;
  logger?: MigrationLogger;
};

/**
 * Startup gate. AUTO_MIGRATE=true applies pending files; otherwise startup
 * checks status and refuses to serve traffic on a stale or drifted schema.
 * ALLOW_PENDING_MIGRATIONS is only a non-production test convenience.
 */
export async function prepareDatabase(
  options: PrepareDatabaseOptions,
): Promise<void> {
  const logger = options.logger ?? ((message) => console.log(message));
  const common = {
    connectionString: options.connectionString,
    ...(options.migrationsDir === undefined
      ? {}
      : {migrationsDir: options.migrationsDir}),
    ...(options.schema === undefined ? {} : {schema: options.schema}),
  };

  if (options.autoMigrate) {
    const result = await runMigrations({...common, logger});
    if (result.applied.length > 0) {
      logger(`Applied database migrations: ${result.applied.join(', ')}`);
    } else {
      logger('Database schema is up to date');
    }
    return;
  }

  const status = await getMigrationStatus(common);
  if (status.drifted.length > 0) {
    throw new Error(
      `Database migration checksum drift: ${status.drifted.join(', ')}. Restore the original files or add a forward migration.`,
    );
  }
  if (status.pending.length === 0) {
    return;
  }

  const message = `Database migrations are pending (${status.pending.join(
    ', ',
  )}); run npm run db:migrate before starting the server`;
  if (options.allowPending) {
    logger(`WARNING: ${message}`);
    return;
  }
  throw new Error(message);
}
