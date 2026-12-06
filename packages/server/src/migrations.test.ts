import {readFileSync} from 'node:fs';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

import {Client} from 'pg';
import {afterAll, describe, expect, it} from 'vitest';

import {
  createMigration,
  getMigrationStatus,
  rollbackMigration,
  runMigrations,
  splitSqlStatements,
} from './migrations.js';
import {prepareDatabase} from './migrations-startup.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';
const RUN_DB_TESTS = TEST_DATABASE_URL !== '';
const describeDb = RUN_DB_TESTS ? describe : describe.skip;

const MIGRATIONS_DIR = new URL('../../../migrations', import.meta.url).pathname;

type SchemaHarness = {
  schema: string;
  url: string;
  client: Client;
};

async function createSchema(): Promise<SchemaHarness> {
  const schema = `migration_test_${randomUUID().replaceAll('-', '_')}`;
  const client = new Client({connectionString: TEST_DATABASE_URL});
  await client.connect();
  await client.query(`CREATE SCHEMA "${schema}"`);
  return {client, schema, url: TEST_DATABASE_URL!};
}

async function dropSchema(harness: SchemaHarness): Promise<void> {
  await harness.client.query(`DROP SCHEMA IF EXISTS "${harness.schema}" CASCADE`);
  await harness.client.end();
}

function options(harness: SchemaHarness, migrationsDir = MIGRATIONS_DIR) {
  return {
    connectionString: harness.url,
    migrationsDir,
    schema: harness.schema,
  };
}

describeDb('migration runner', () => {
  it('applies from empty and is idempotent', async () => {
    const harness = await createSchema();
    try {
      const first = await runMigrations(options(harness));
      expect(first.applied).toEqual([
        '0001_baseline.sql',
        '0002_buckets_keys_expand.sql',
        '0003_buckets_keys_constraints.sql',
        '0004_flowdoc_transfers.sql',
        '0005_flowdoc_concurrency.sql',
        '0006_flowdoc_audit_created_idx.sql',
        '0007_multi_instance.sql',
      ]);

      const status = await getMigrationStatus(options(harness));
      expect(status.pending).toEqual([]);
      expect(status.drifted).toEqual([]);
      expect(status.applied).toHaveLength(7);

      const second = await runMigrations(options(harness));
      expect(second.applied).toEqual([]);
      expect(second.alreadyApplied).toHaveLength(7);
    } finally {
      await dropSchema(harness);
    }
  });

  it('applies 0007 and backfills history sequence order', async () => {
    const harness = await createSchema();
    const dir = await mkdtemp(path.join(tmpdir(), 'flowdoc-0007-'));
    try {
      // Apply 0001–0006 only, so fixtures exist when 0007 backfills.
      for (const name of [
        '0001_baseline.sql',
        '0002_buckets_keys_expand.sql',
        '0003_buckets_keys_constraints.sql',
        '0004_flowdoc_transfers.sql',
        '0005_flowdoc_concurrency.sql',
        '0006_flowdoc_audit_created_idx.sql',
      ]) {
        await writeFile(
          path.join(dir, name),
          readFileSync(path.join(MIGRATIONS_DIR, name)),
          'utf8',
        );
      }
      await runMigrations(options(harness, dir));
      await harness.client.query(`SET search_path TO "${harness.schema}"`);

      // Insert out of created_at order to prove ordering does not rely on id.
      await harness.client.query(
        `INSERT INTO documents (id, title, state, bucket, key) VALUES
           ('doc-a', 'A', decode('01','hex'), 'default', 'doc-a'),
           ('doc-b', 'B', decode('02','hex'), 'default', 'doc-b')`,
      );
      await harness.client.query(
        `INSERT INTO document_versions
           (document_id, actor_id, actor_name, summary, state, created_at)
         VALUES
           ('doc-a', 'u1', 'User One', 'third',  decode('03','hex'), now() - interval '1 day'),
           ('doc-b', 'u2', 'User Two', 'only',   decode('04','hex'), now()),
           ('doc-a', 'u1', 'User One', 'first',  decode('01','hex'), now() - interval '3 days'),
           ('doc-a', 'u1', 'User One', 'second', decode('02','hex'), now() - interval '2 days')`,
      );

      const applied = await runMigrations(options(harness));
      expect(applied.applied).toEqual(['0007_multi_instance.sql']);

      const columns = await harness.client.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = $1
            AND ((table_name = 'documents' AND column_name IN ('state_vector','state_revision','history_seq'))
              OR (table_name = 'document_versions' AND column_name IN ('version_seq','state_sha256','instance_id')))
          ORDER BY table_name, column_name`,
        [harness.schema],
      );
      expect(
        columns.rows.map((r) => `${r.table_name}.${r.column_name}`),
      ).toEqual([
        'document_versions.instance_id',
        'document_versions.state_sha256',
        'document_versions.version_seq',
        'documents.history_seq',
        'documents.state_revision',
        'documents.state_vector',
      ]);

      const versions = await harness.client.query(
        `SELECT document_id, version_seq, summary
           FROM document_versions
          ORDER BY document_id, version_seq`,
      );
      expect(
        versions.rows.map(
          (r) => `${r.document_id}:${r.version_seq}:${r.summary}`,
        ),
      ).toEqual([
        'doc-a:1:first',
        'doc-a:2:second',
        'doc-a:3:third',
        'doc-b:1:only',
      ]);

      const history = await harness.client.query(
        `SELECT id, history_seq FROM documents ORDER BY id`,
      );
      expect(history.rows.map((r) => `${r.id}:${r.history_seq}`)).toEqual([
        'doc-a:3',
        'doc-b:1',
      ]);

      await expect(
        harness.client.query(
          `INSERT INTO document_versions
             (document_id, actor_id, actor_name, summary, state, version_seq)
           VALUES ('doc-a', 'u1', 'User One', 'dup seq', decode('05','hex'), 1)`,
        ),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'document_versions_document_seq_idx',
      });

      await harness.client.query(
        `INSERT INTO document_versions
           (document_id, actor_id, actor_name, summary, state, version_seq, state_sha256)
         VALUES ('doc-a', 'u1', 'User One', 'hash one', decode('06','hex'), 4, 'sha-a')`,
      );
      await expect(
        harness.client.query(
          `INSERT INTO document_versions
             (document_id, actor_id, actor_name, summary, state, version_seq, state_sha256)
           VALUES ('doc-a', 'u1', 'User One', 'hash two', decode('07','hex'), 5, 'sha-a')`,
        ),
      ).rejects.toMatchObject({
        code: '23505',
        constraint: 'document_versions_document_state_sha256_idx',
      });

      const nullHashes = await harness.client.query(
        `INSERT INTO document_versions
           (document_id, actor_id, actor_name, summary, state, version_seq)
         VALUES ('doc-a', 'u1', 'User One', 'null one', decode('08','hex'), 6),
                ('doc-a', 'u1', 'User One', 'null two', decode('09','hex'), 7)`,
      );
      expect(nullHashes.rowCount).toBe(2);
    } finally {
      await rm(dir, {force: true, recursive: true});
      await dropSchema(harness);
    }
  });

  it('refuses checksum drift for an applied migration', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      await harness.client.query(
        `UPDATE "${harness.schema}".schema_migrations
            SET checksum = 'tampered'
          WHERE name = '0002_buckets_keys_expand.sql'`,
      );

      await expect(runMigrations(options(harness))).rejects.toThrow(
        /checksum/i,
      );
      const status = await getMigrationStatus(options(harness));
      expect(status.drifted).toContain('0002_buckets_keys_expand.sql');
    } finally {
      await dropSchema(harness);
    }
  });

  it('serializes concurrent runners with an advisory lock', async () => {
    const harness = await createSchema();
    try {
      const [first, second] = await Promise.all([
        runMigrations(options(harness)),
        runMigrations(options(harness)),
      ]);
      const applied = [...first.applied, ...second.applied];
      expect(applied.sort()).toEqual([
        '0001_baseline.sql',
        '0002_buckets_keys_expand.sql',
        '0003_buckets_keys_constraints.sql',
        '0004_flowdoc_transfers.sql',
        '0005_flowdoc_concurrency.sql',
        '0006_flowdoc_audit_created_idx.sql',
        '0007_multi_instance.sql',
      ]);
      const status = await getMigrationStatus(options(harness));
      expect(status.applied).toHaveLength(7);
    } finally {
      await dropSchema(harness);
    }
  });

  it('allows CREATE INDEX CONCURRENTLY only with the no-transaction directive', async () => {
    const harness = await createSchema();
    const dir = await mkdtemp(path.join(tmpdir(), 'flowdoc-migrations-'));
    try {
      await writeFile(
        path.join(dir, '0001_concurrent.sql'),
        [
          '-- flowdoc:no-transaction',
          'CREATE TABLE flowdoc_concurrent (id integer);',
          'CREATE INDEX CONCURRENTLY flowdoc_concurrent_idx ON flowdoc_concurrent (id);',
        ].join('\n'),
        'utf8',
      );
      const result = await runMigrations({
        ...options(harness, dir),
      });
      expect(result.applied).toEqual(['0001_concurrent.sql']);
    } finally {
      await rm(dir, {force: true, recursive: true});
      await dropSchema(harness);
    }
  });

  it('rejects CREATE INDEX CONCURRENTLY inside the default transaction', async () => {
    const harness = await createSchema();
    const dir = await mkdtemp(path.join(tmpdir(), 'flowdoc-migrations-'));
    try {
      await writeFile(
        path.join(dir, '0001_transactional.sql'),
        [
          'CREATE TABLE flowdoc_transactional (id integer);',
          'CREATE INDEX CONCURRENTLY flowdoc_transactional_idx ON flowdoc_transactional (id);',
        ].join('\n'),
        'utf8',
      );
      await expect(
        runMigrations({...options(harness, dir)}),
      ).rejects.toThrow(/transaction/i);
      const status = await getMigrationStatus({...options(harness, dir)});
      expect(status.pending).toEqual(['0001_transactional.sql']);
    } finally {
      await rm(dir, {force: true, recursive: true});
      await dropSchema(harness);
    }
  });

  it('rolls back migrations at or above a number', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const result = await rollbackMigration(2, options(harness));
      expect(result.reverted).toEqual([
        '0007_multi_instance.sql',
        '0006_flowdoc_audit_created_idx.sql',
        '0005_flowdoc_concurrency.sql',
        '0004_flowdoc_transfers.sql',
        '0003_buckets_keys_constraints.sql',
        '0002_buckets_keys_expand.sql',
      ]);
      const status = await getMigrationStatus(options(harness));
      expect(status.pending).toEqual([
        '0002_buckets_keys_expand.sql',
        '0003_buckets_keys_constraints.sql',
        '0004_flowdoc_transfers.sql',
        '0005_flowdoc_concurrency.sql',
        '0006_flowdoc_audit_created_idx.sql',
        '0007_multi_instance.sql',
      ]);
    } finally {
      await dropSchema(harness);
    }
  });

  it('creates a numbered migration scaffold', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'flowdoc-create-'));
    try {
      await writeFile(path.join(dir, '0001_baseline.sql'), '', 'utf8');
      const created = await createMigration('Add widgets', {migrationsDir: dir});
      expect(path.basename(created)).toBe('0002_add_widgets.sql');
    } finally {
      await rm(dir, {force: true, recursive: true});
    }
  });

  it('checks AUTO_MIGRATE startup behavior', async () => {
    const harness = await createSchema();
    try {
      await expect(
        prepareDatabase({
          allowPending: false,
          autoMigrate: false,
          connectionString: harness.url,
          migrationsDir: MIGRATIONS_DIR,
          schema: harness.schema,
        }),
      ).rejects.toThrow('run npm run db:migrate');

      await prepareDatabase({
        allowPending: true,
        autoMigrate: false,
        connectionString: harness.url,
        migrationsDir: MIGRATIONS_DIR,
        schema: harness.schema,
      });

      await prepareDatabase({
        allowPending: false,
        autoMigrate: true,
        connectionString: harness.url,
        migrationsDir: MIGRATIONS_DIR,
        schema: harness.schema,
      });
      const status = await getMigrationStatus(options(harness));
      expect(status.pending).toEqual([]);
    } finally {
      await dropSchema(harness);
    }
  });
});

describe('audit retention cutoff migration', () => {
  const up = readFileSync(
    path.join(MIGRATIONS_DIR, '0006_flowdoc_audit_created_idx.sql'),
    'utf8',
  );
  const down = readFileSync(
    path.join(MIGRATIONS_DIR, '0006_flowdoc_audit_created_idx.down.sql'),
    'utf8',
  );

  it('creates an idempotent index led by the retention cutoff', () => {
    expect(up).toContain('CREATE INDEX IF NOT EXISTS flowdoc_transfers_created_at_idx');
    expect(up).toContain('ON flowdoc_transfers (created_at)');
  });

  it('drops the index idempotently on rollback', () => {
    expect(down).toContain('DROP INDEX IF EXISTS flowdoc_transfers_created_at_idx');
  });
});

describe('SQL statement splitter', () => {
  it('keeps semicolons inside strings, comments, and dollar quotes', () => {
    const sql = [
      "INSERT INTO t VALUES ('a;b');",
      '-- a ; comment',
      'CREATE FUNCTION f() RETURNS void AS $$',
      'BEGIN',
      '  PERFORM 1;',
      'END;',
      '$$ LANGUAGE plpgsql;',
      '/* block ; comment */ SELECT "a;b";',
    ].join('\n');

    expect(splitSqlStatements(sql)).toEqual([
      "INSERT INTO t VALUES ('a;b')",
      '-- a ; comment\nCREATE FUNCTION f() RETURNS void AS $$\nBEGIN\n  PERFORM 1;\nEND;\n$$ LANGUAGE plpgsql',
      '/* block ; comment */ SELECT "a;b"',
    ]);
  });
});

describeDb('migration cleanup', () => {
  afterAll(async () => {
    // No shared state: every test drops its own schema.
  });

  it('has no leaked test schemas', async () => {
    const client = new Client({connectionString: TEST_DATABASE_URL});
    await client.connect();
    try {
      const result = await client.query(
        `SELECT schema_name FROM information_schema.schemata
          WHERE schema_name LIKE 'migration_test_%'`,
      );
      expect(result.rows).toEqual([]);
    } finally {
      await client.end();
    }
  });
});
