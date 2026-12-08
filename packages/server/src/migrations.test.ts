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
        '0007_templates.sql',
        '0008_document_workflow.sql',
        '0009_comment_blocking_events.sql',
        '0010_lifecycle_sequences.sql',
        '0011_template_sections.sql',
        '0012_multi_instance.sql',
        '0013_document_tree.sql',
        '0014_document_tree_event_seq.sql',
        '0015_document_tree_history.sql',
        '0016_template_tree_blueprints.sql',
        '0017_tree_lifecycle_security.sql',
      ]);

      const status = await getMigrationStatus(options(harness));
      expect(status.pending).toEqual([]);
      expect(status.drifted).toEqual([]);
      expect(status.applied).toHaveLength(17);

      const second = await runMigrations(options(harness));
      expect(second.applied).toEqual([]);
      expect(second.alreadyApplied).toHaveLength(17);
    } finally {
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
        '0007_templates.sql',
        '0008_document_workflow.sql',
        '0009_comment_blocking_events.sql',
        '0010_lifecycle_sequences.sql',
        '0011_template_sections.sql',
        '0012_multi_instance.sql',
        '0013_document_tree.sql',
        '0014_document_tree_event_seq.sql',
        '0015_document_tree_history.sql',
        '0016_template_tree_blueprints.sql',
        '0017_tree_lifecycle_security.sql',
      ]);
      const status = await getMigrationStatus(options(harness));
      expect(status.applied).toHaveLength(17);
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
        '0017_tree_lifecycle_security.sql',
        '0016_template_tree_blueprints.sql',
        '0015_document_tree_history.sql',
        '0014_document_tree_event_seq.sql',
        '0013_document_tree.sql',
        '0012_multi_instance.sql',
        '0011_template_sections.sql',
        '0010_lifecycle_sequences.sql',
        '0009_comment_blocking_events.sql',
        '0008_document_workflow.sql',
        '0007_templates.sql',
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
        '0007_templates.sql',
        '0008_document_workflow.sql',
        '0009_comment_blocking_events.sql',
        '0010_lifecycle_sequences.sql',
        '0011_template_sections.sql',
        '0012_multi_instance.sql',
        '0013_document_tree.sql',
        '0014_document_tree_event_seq.sql',
        '0015_document_tree_history.sql',
        '0016_template_tree_blueprints.sql',
        '0017_tree_lifecycle_security.sql',
      ]);
    } finally {
      await dropSchema(harness);
    }
  });

  it('replays 0016 forward and pre-cutover down SQL idempotently', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      await harness.client.query(`SET search_path TO "${harness.schema}"`);
      const up = readFileSync(
        path.join(MIGRATIONS_DIR, '0016_template_tree_blueprints.sql'),
        'utf8',
      );
      const down = readFileSync(
        path.join(MIGRATIONS_DIR, '0016_template_tree_blueprints.down.sql'),
        'utf8',
      );
      for (let pass = 0; pass < 2; pass += 1) {
        for (const statement of splitSqlStatements(down)) {
          await harness.client.query(statement);
        }
        for (const statement of splitSqlStatements(up)) {
          await harness.client.query(statement);
        }
      }
      const marker = await harness.client.query(
        `SELECT to_regclass($1) AS name`,
        [`${harness.schema}.document_tree_content`],
      );
      expect(marker.rows[0]?.name).toBe('document_tree_content');
    } finally {
      await dropSchema(harness);
    }
  });

  it('creates the template and workflow tables', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const tables = await harness.client.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = $1 ORDER BY table_name`,
        [harness.schema],
      );
      expect(tables.rows.map((r) => r.table_name)).toEqual(
        expect.arrayContaining([
          'templates', 'document_blocks', 'document_block_signoffs',
          'document_status_events', 'comment_blocking_events',
          'document_sections', 'document_block_lock_events',
        ]),
      );
      const cols = await harness.client.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'comment_threads'`,
        [harness.schema],
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual(
        expect.arrayContaining(['block_id', 'blocking']),
      );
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

describe('lifecycle sequences migration', () => {
  const up = readFileSync(
    path.join(MIGRATIONS_DIR, '0010_lifecycle_sequences.sql'),
    'utf8',
  );
  const down = readFileSync(
    path.join(MIGRATIONS_DIR, '0010_lifecycle_sequences.down.sql'),
    'utf8',
  );

  it('adds identity sequences, durable invalidation, and restricted templates', () => {
    expect(up).toContain('GENERATED ALWAYS AS IDENTITY');
    expect(up).toContain('acceptance_invalidated_at');
    expect(up).toContain('document_status_events_seq_idx');
    expect(up).toContain('ON DELETE RESTRICT');
    expect(up).not.toMatch(
      /templates[^;]*ON DELETE CASCADE/is,
    );
  });

  it('restores the prior shape on rollback', () => {
    expect(down).toContain('DROP COLUMN IF EXISTS acceptance_invalidated_at');
    expect(down).toContain('ON DELETE CASCADE');
    expect(down).toContain('document_status_events_latest_idx');
  });
});

describe('template sections migration', () => {
  const up = readFileSync(
    path.join(MIGRATIONS_DIR, '0011_template_sections.sql'),
    'utf8',
  );
  const down = readFileSync(
    path.join(MIGRATIONS_DIR, '0011_template_sections.down.sql'),
    'utf8',
  );

  it('adds schema-2 document, event, sign-off, section, and lock columns', () => {
    expect(up).toContain('template_schema_version');
    expect(up).toContain('workflow_id');
    expect(up).toContain('workflow_version');
    expect(up).toContain('digest_version');
    expect(up).toContain('guard_results');
    expect(up).toContain('decision_context');
    expect(up).toContain('review_unit');
    expect(up).toContain('CREATE TABLE IF NOT EXISTS document_sections');
    expect(up).toContain('lock_override_roles');
    expect(up).toContain('ADD COLUMN IF NOT EXISTS section_key');
    expect(up).toContain('ADD COLUMN IF NOT EXISTS readonly');
    expect(up).toContain('ADD COLUMN IF NOT EXISTS locked');
    expect(up).toContain(
      'CREATE TABLE IF NOT EXISTS document_block_lock_events',
    );
    expect(up).toContain('document_blocks_section_idx');
    expect(up).toContain('document_block_lock_events_seq_idx');
  });

  it('drops every added object idempotently on rollback', () => {
    expect(down).toContain('DROP TABLE IF EXISTS document_block_lock_events');
    expect(down).toContain('DROP TABLE IF EXISTS document_sections');
    expect(down).toContain('DROP INDEX IF EXISTS document_blocks_section_idx');
    expect(down).toContain(
      'DROP INDEX IF EXISTS document_block_lock_events_seq_idx',
    );
    expect(down).toContain('DROP COLUMN IF EXISTS template_schema_version');
    expect(down).toContain('DROP COLUMN IF EXISTS digest_version');
    expect(down).toContain('DROP COLUMN IF EXISTS from_state');
    expect(down).toContain('DROP COLUMN IF EXISTS review_unit');
    expect(down).toContain('DROP COLUMN IF EXISTS section_key');
    expect(down).toContain('DROP COLUMN IF EXISTS readonly');
    expect(down).toContain('DROP COLUMN IF EXISTS locked');
  });
});

describe('comment blocking events migration', () => {
  const up = readFileSync(
    path.join(MIGRATIONS_DIR, '0009_comment_blocking_events.sql'),
    'utf8',
  );
  const down = readFileSync(
    path.join(MIGRATIONS_DIR, '0009_comment_blocking_events.down.sql'),
    'utf8',
  );

  it('creates the append-only event table and lookup index', () => {
    expect(up).toContain(
      'CREATE TABLE IF NOT EXISTS comment_blocking_events',
    );
    expect(up).toContain('blocking    boolean NOT NULL');
    expect(up).not.toMatch(
      /thread_id[^,]*REFERENCES\s+comment_threads/,
    );
    expect(up).toContain(
      'ON comment_blocking_events (document_id, thread_id, created_at DESC)',
    );
  });

  it('drops the event table and index idempotently on rollback', () => {
    expect(down).toContain(
      'DROP INDEX IF EXISTS comment_blocking_events_thread_idx',
    );
    expect(down).toContain('DROP TABLE IF EXISTS comment_blocking_events');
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
