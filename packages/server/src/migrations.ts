import {createHash} from 'node:crypto';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {Client} from 'pg';

const MIGRATION_LOCK_ID = 1178816855;
const MIGRATION_FILE_RE = /^(\d{4})_(.+)\.sql$/;
const HISTORY_TABLE = 'schema_migrations';

export type MigrationLogger = (message: string) => void;

export type MigrationOptions = {
  connectionString?: string;
  migrationsDir?: string;
  schema?: string;
  logger?: MigrationLogger;
};

export type MigrationRecord = {
  name: string;
  checksum: string;
  appliedAt: string;
};

export type MigrationRunResult = {
  applied: string[];
  alreadyApplied: string[];
};

export type MigrationStatus = {
  applied: MigrationRecord[];
  pending: string[];
  drifted: string[];
};

export type RollbackResult = {
  reverted: string[];
};

type MigrationFile = {
  name: string;
  number: number;
  sql: string;
  checksum: string;
  noTransaction: boolean;
};

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let index = 0;

  while (index < sql.length) {
    const character = sql[index]!;
    const next = sql[index + 1];

    if (character === '-' && next === '-') {
      index += 2;
      while (index < sql.length && sql[index] !== '\n') {
        index += 1;
      }
      continue;
    }

    if (character === '/' && next === '*') {
      index += 2;
      while (
        index < sql.length &&
        !(sql[index] === '*' && sql[index + 1] === '/')
      ) {
        index += 1;
      }
      index += 2;
      continue;
    }

    if (character === "'") {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === "'" && sql[index + 1] === "'") {
          index += 2;
          continue;
        }
        if (sql[index] === "'") {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }

    if (character === '"') {
      index += 1;
      while (index < sql.length) {
        if (sql[index] === '"' && sql[index + 1] === '"') {
          index += 2;
          continue;
        }
        if (sql[index] === '"') {
          index += 1;
          break;
        }
        index += 1;
      }
      continue;
    }

    if (character === '$') {
      const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(
        sql.slice(index),
      );
      const tag = match?.[0];
      if (tag !== undefined) {
        const close = sql.indexOf(tag, index + tag.length);
        index = close === -1 ? sql.length : close + tag.length;
        continue;
      }
    }

    if (character === ';') {
      const statement = sql.slice(start, index).trim();
      if (statement !== '') {
        statements.push(statement);
      }
      start = index + 1;
    }

    index += 1;
  }

  const tail = sql.slice(start).trim();
  if (tail !== '') {
    statements.push(tail);
  }
  return statements;
}

export function defaultMigrationsDir(): string {
  const configured = process.env.MIGRATIONS_DIR?.trim();
  if (configured !== undefined && configured !== '') {
    return configured;
  }

  const candidates = [
    fileURLToPath(new URL('../../../migrations', import.meta.url)),
    fileURLToPath(new URL('../../migrations', import.meta.url)),
    path.join(process.cwd(), 'migrations'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

export function readMigrationFiles(migrationsDir: string): MigrationFile[] {
  const files = readdirSync(migrationsDir)
    .filter(
      (name) =>
        MIGRATION_FILE_RE.test(name) && !name.endsWith('.down.sql'),
    )
    .sort();

  return files.map((name) => {
    const match = MIGRATION_FILE_RE.exec(name)!;
    const sql = readFileSync(path.join(migrationsDir, name), 'utf8');
    return {
      checksum: sha256(sql),
      name,
      noTransaction: /^\s*--\s*flowdoc:no-transaction\b/.test(sql),
      number: Number(match[1]),
      sql,
    };
  });
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

async function connect(options: MigrationOptions): Promise<Client> {
  const connectionString =
    options.connectionString ?? process.env.DATABASE_URL;
  if (connectionString === undefined || connectionString === '') {
    throw new Error('DATABASE_URL is required to run migrations');
  }
  const client = new Client({connectionString});
  await client.connect();
  if (options.schema !== undefined && options.schema !== '') {
    await client.query(`SET search_path TO ${quoteIdentifier(options.schema)}`);
  }
  return client;
}

async function ensureHistoryTable(client: Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${HISTORY_TABLE} (
      name       text PRIMARY KEY,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function appliedRecords(client: Client): Promise<Map<string, MigrationRecord>> {
  const result = await client.query<{
    name: string;
    checksum: string;
    applied_at: Date;
  }>(
    `SELECT name, checksum, applied_at
       FROM ${HISTORY_TABLE}
      ORDER BY name ASC`,
  );
  return new Map(
    result.rows.map((row) => [
      row.name,
      {
        appliedAt: new Date(row.applied_at).toISOString(),
        checksum: row.checksum,
        name: row.name,
      },
    ]),
  );
}

function driftMessage(name: string): string {
  return `Migration checksum drift detected for ${name}; restore the original file or write a new forward migration`;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

/**
 * Poll `pg_try_advisory_lock` instead of waiting inside `pg_advisory_lock`.
 * A session parked inside the blocking variant holds a snapshot that
 * `CREATE INDEX CONCURRENTLY` then waits for, which deadlocks two runners.
 */
async function acquireLock(
  client: Client,
  logger?: MigrationLogger,
): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const result = await client.query<{locked: boolean}>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [MIGRATION_LOCK_ID],
    );
    if (result.rows[0]?.locked === true) {
      return;
    }
    logger?.('Waiting for another migration runner…');
    await delay(100);
  }
  throw new Error('Timed out waiting for the database migration lock');
}

async function runFile(client: Client, file: MigrationFile): Promise<void> {
  if (file.noTransaction) {
    for (const statement of splitSqlStatements(file.sql)) {
      await client.query(statement);
    }
    await client.query(
      `INSERT INTO ${HISTORY_TABLE} (name, checksum) VALUES ($1, $2)`,
      [file.name, file.checksum],
    );
    return;
  }

  await client.query('BEGIN');
  try {
    await client.query(file.sql);
    await client.query(
      `INSERT INTO ${HISTORY_TABLE} (name, checksum) VALUES ($1, $2)`,
      [file.name, file.checksum],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function runMigrations(
  options: MigrationOptions = {},
): Promise<MigrationRunResult> {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
  const files = readMigrationFiles(migrationsDir);
  const client = await connect(options);
  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  try {
    await acquireLock(client, options.logger);
    await ensureHistoryTable(client);
    const records = await appliedRecords(client);

    for (const file of files) {
      const record = records.get(file.name);
      if (record !== undefined) {
        if (record.checksum !== file.checksum) {
          throw new Error(driftMessage(file.name));
        }
        alreadyApplied.push(file.name);
        continue;
      }
      await runFile(client, file);
      applied.push(file.name);
    }

    return {alreadyApplied, applied};
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
      .catch(() => undefined);
    await client.end();
  }
}

export async function getMigrationStatus(
  options: MigrationOptions = {},
): Promise<MigrationStatus> {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
  const files = readMigrationFiles(migrationsDir);
  const client = await connect(options);
  try {
    await ensureHistoryTable(client);
    const records = await appliedRecords(client);
    const fileByName = new Map(files.map((file) => [file.name, file]));
    const pending = files
      .filter((file) => !records.has(file.name))
      .map((file) => file.name);
    const drifted: string[] = [];

    for (const [name, record] of records) {
      const file = fileByName.get(name);
      if (file === undefined) {
        drifted.push(name);
      } else if (file.checksum !== record.checksum) {
        drifted.push(name);
      }
    }

    return {
      applied: [...records.values()],
      drifted: drifted.sort(),
      pending,
    };
  } finally {
    await client.end();
  }
}

export async function rollbackMigration(
  number: number,
  options: MigrationOptions = {},
): Promise<RollbackResult> {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
  const files = readMigrationFiles(migrationsDir);
  const client = await connect(options);
  const reverted: string[] = [];

  try {
    await acquireLock(client, options.logger);
    await ensureHistoryTable(client);
    const records = await appliedRecords(client);

    const targets = files
      .filter((file) => file.number >= number && records.has(file.name))
      .sort((left, right) => right.number - left.number);

    for (const file of targets) {
      const downPath = path.join(
        migrationsDir,
        `${file.name.slice(0, -'.sql'.length)}.down.sql`,
      );
      if (!existsSync(downPath)) {
        throw new Error(
          `No down migration for ${file.name}; production policy is forward-fix`,
        );
      }
      const downSql = readFileSync(downPath, 'utf8');
      if (/^\s*--\s*flowdoc:no-transaction\b/.test(downSql)) {
        for (const statement of splitSqlStatements(downSql)) {
          await client.query(statement);
        }
      } else {
        await client.query('BEGIN');
        try {
          await client.query(downSql);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      }
      await client.query(
        `DELETE FROM ${HISTORY_TABLE} WHERE name = $1`,
        [file.name],
      );
      reverted.push(file.name);
    }

    return {reverted};
  } finally {
    await client
      .query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID])
      .catch(() => undefined);
    await client.end();
  }
}

function migrationSlug(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug === '' ? 'migration' : slug;
}

export async function createMigration(
  name: string,
  options: Pick<MigrationOptions, 'migrationsDir'> = {},
): Promise<string> {
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();
  const existing = readdirSync(migrationsDir)
    .map((file) => /^(\d{4})_/.exec(file)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number);
  const next = Math.max(0, ...existing) + 1;
  const filename = `${String(next).padStart(4, '0')}_${migrationSlug(name)}.sql`;
  const target = path.join(migrationsDir, filename);
  writeFileSync(
    target,
    `-- ${name}\n\n-- Write the forward migration here. Start the file with\n-- "-- flowdoc:no-transaction" only when it contains a concurrently built\n-- index or other statement Postgres refuses inside a transaction.\n`,
    'utf8',
  );
  return target;
}
