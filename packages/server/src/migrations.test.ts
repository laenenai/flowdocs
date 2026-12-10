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
const itDb = (name: string, fn: () => unknown, timeout = 30_000) => it(name, fn, timeout);

const MIGRATIONS_DIR = new URL('../../../migrations', import.meta.url).pathname;

const BASELINE_MIGRATIONS = [
  '0001_baseline.sql',
  '0002_buckets_keys_expand.sql',
  '0003_buckets_keys_constraints.sql',
  '0004_flowdoc_transfers.sql',
  '0005_flowdoc_concurrency.sql',
  '0006_flowdoc_audit_created_idx.sql',
  '0007_templates_v1.sql',
  '0008_tree_v1.sql',
  '0009_tree_review_lifecycle.sql',
  '0010_tree_review_stream.sql',
  '0011_pdf_assets.sql',
  '0012_comment_pdf_anchor.sql',
  '0013_pdf_annotations.sql',
  '0014_pdf_audit_events.sql',
];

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

  itDb('applies from empty and is idempotent', async () => {
    const harness = await createSchema();
    try {
      const first = await runMigrations(options(harness));
      expect(first.applied).toEqual(BASELINE_MIGRATIONS);

      const status = await getMigrationStatus(options(harness));
      expect(status.pending).toEqual([]);
      expect(status.drifted).toEqual([]);
      expect(status.applied).toHaveLength(BASELINE_MIGRATIONS.length);

      const second = await runMigrations(options(harness));
      expect(second.applied).toEqual([]);
      expect(second.alreadyApplied).toHaveLength(BASELINE_MIGRATIONS.length);
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('refuses checksum drift for an applied migration', async () => {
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

  itDb('serializes concurrent runners with an advisory lock', async () => {
    const harness = await createSchema();
    try {
      const [first, second] = await Promise.all([
        runMigrations(options(harness)),
        runMigrations(options(harness)),
      ]);
      const applied = [...first.applied, ...second.applied];
      expect(applied.sort()).toEqual(BASELINE_MIGRATIONS);
      const status = await getMigrationStatus(options(harness));
      expect(status.applied).toHaveLength(BASELINE_MIGRATIONS.length);
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('allows CREATE INDEX CONCURRENTLY only with the no-transaction directive', async () => {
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

  itDb('rejects CREATE INDEX CONCURRENTLY inside the default transaction', async () => {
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

  itDb('rolls back migrations at or above a number', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const result = await rollbackMigration(2, options(harness));
      expect(result.reverted).toEqual([
        '0014_pdf_audit_events.sql',
        '0013_pdf_annotations.sql',
        '0012_comment_pdf_anchor.sql',
        '0011_pdf_assets.sql',
        '0010_tree_review_stream.sql',
        '0009_tree_review_lifecycle.sql',
        '0008_tree_v1.sql',
        '0007_templates_v1.sql',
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
        '0007_templates_v1.sql',
        '0008_tree_v1.sql',
        '0009_tree_review_lifecycle.sql',
        '0010_tree_review_stream.sql',
        '0011_pdf_assets.sql',
        '0012_comment_pdf_anchor.sql',
        '0013_pdf_annotations.sql',
        '0014_pdf_audit_events.sql',
      ]);
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('applies the tree v1 baseline with no document-template columns', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const columns = await harness.client.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'templates'`,
        [harness.schema],
      );
      expect(columns.rows.map((row) => row.column_name)).not.toContain(
        'schema_version',
      );
      await harness.client.query(`SET search_path TO "${harness.schema}"`);
      const insert = (id: string, manifest: string) =>
        harness.client.query(
          `INSERT INTO templates (template_id, version, scope, status, label, manifest, manifest_hash)
           VALUES ($1, '1.0.0', 'deployment', 'published', '{}'::jsonb,
                   $2::jsonb, 'h')`,
          [id, manifest],
        );
      for (const [index, manifest] of [
        '{}',
        '{"schema":1}',
        '{"kind":"tree"}',
        '{"schema":null,"kind":"tree"}',
        '{"schema":1,"kind":null}',
        '{"schema":null,"kind":null}',
        '{"schema":3,"kind":"tree"}',
      ].entries()) {
        await expect(insert(`invalid-${index}`, manifest)).rejects.toThrow(
          /templates_manifest_v1_check/,
        );
      }
      await expect(
        insert('valid-tree', '{"schema":1,"kind":"tree"}'),
      ).resolves.toBeDefined();
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('creates the tree v1 tables without document-template tables', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const tables = await harness.client.query(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = $1 ORDER BY table_name`,
        [harness.schema],
      );
      const names = tables.rows.map((r) => r.table_name);
      expect(names).toEqual(
        expect.arrayContaining([
          'templates',
          'document_trees',
          'document_nodes',
          'document_tree_content',
          'document_tree_events',
          'document_tree_snapshots',
          'tree_section_blocks',
          'tree_section_signoffs',
          'tree_review_events',
          'tree_section_block_lock_events',
          'tree_legal_holds',
          'tree_erasure_requests',
          'tree_security_ledger',
        ]),
      );
      expect(names).not.toEqual(
        expect.arrayContaining([
          'document_blocks',
          'document_block_signoffs',
          'document_status_events',
          'document_sections',
          'document_block_lock_events',
          'comment_blocking_events',
        ]),
      );
      const cols = await harness.client.query(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'comment_threads'`,
        [harness.schema],
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual(
        expect.arrayContaining(['block_id']),
      );
      expect(cols.rows.map((r) => r.column_name)).not.toEqual(
        expect.arrayContaining(['blocking']),
      );
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('grants the invalidation outbox to the runtime and retention roles', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const table = `"${harness.schema}".tree_content_invalidations`;
      const result = await harness.client.query<{
        runtime_select: boolean;
        runtime_insert: boolean;
        runtime_update: boolean;
        runtime_delete: boolean;
        retention_select: boolean;
        retention_insert: boolean;
        retention_update: boolean;
        retention_delete: boolean;
      }>(
        `SELECT
           has_table_privilege('flowdoc_tree_runtime', $1, 'SELECT') AS runtime_select,
           has_table_privilege('flowdoc_tree_runtime', $1, 'INSERT') AS runtime_insert,
           has_table_privilege('flowdoc_tree_runtime', $1, 'UPDATE') AS runtime_update,
           has_table_privilege('flowdoc_tree_runtime', $1, 'DELETE') AS runtime_delete,
           has_table_privilege('flowdoc_tree_retention', $1, 'SELECT') AS retention_select,
           has_table_privilege('flowdoc_tree_retention', $1, 'INSERT') AS retention_insert,
           has_table_privilege('flowdoc_tree_retention', $1, 'UPDATE') AS retention_update,
           has_table_privilege('flowdoc_tree_retention', $1, 'DELETE') AS retention_delete`,
        [table],
      );
      expect(result.rows[0]).toEqual({
        runtime_select: true,
        runtime_insert: true,
        runtime_update: true,
        runtime_delete: true,
        retention_select: true,
        retention_insert: false,
        retention_update: false,
        retention_delete: false,
      });
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('rolls back 0010 after committed review activity', async () => {
    const harness = await createSchema();
    try {
      await runMigrations(options(harness));
      const documentId = randomUUID();
      await harness.client.query(`SET search_path TO "${harness.schema}"`);
      await harness.client.query(
        `INSERT INTO documents(id,bucket,key,title)
         VALUES($1,'default',$2,'Rollback review rows')`,
        [documentId, `rollback/${documentId}`],
      );
      await harness.client.query(
        `INSERT INTO document_trees(document_id) VALUES($1)`,
        [documentId],
      );
      await harness.client.query(
        `INSERT INTO document_tree_events
           (id,document_id,tree_version,type,payload,review_only)
         VALUES ($1,$2,1,'tree.node.renamed','{"type":"tree.node.renamed","treeVersion":1,"nodeId":"n","label":"N","at":"2026-12-08T00:00:00.000Z"}'::jsonb,false),
                ($3,$2,1,'tree.changed','{"type":"tree.changed","treeVersion":1,"at":"2026-12-08T00:00:00.000Z"}'::jsonb,true)`,
        [randomUUID(), documentId, randomUUID()],
      );

      const result = await rollbackMigration(10, options(harness));
      // At-or-above semantics: 0011 and 0012 are above 10, so they revert
      // first, then 0010 — the review rows this test commits and counts on.
      expect(result.reverted).toEqual([
        '0014_pdf_audit_events.sql',
        '0013_pdf_annotations.sql',
        '0012_comment_pdf_anchor.sql',
        '0011_pdf_assets.sql',
        '0010_tree_review_stream.sql',
      ]);

      const remaining = await harness.client.query<{count: string}>(
        `SELECT count(*)::text AS count FROM document_tree_events
          WHERE document_id = $1`,
        [documentId],
      );
      expect(remaining.rows[0]?.count).toBe('1');
      const constraint = await harness.client.query(
        `SELECT 1 FROM pg_constraint
          WHERE conrelid = $1::regclass
            AND conname = 'document_tree_events_document_id_tree_version_key'`,
        [`"${harness.schema}".document_tree_events`],
      );
      expect(constraint.rowCount).toBe(1);
    } finally {
      await dropSchema(harness);
    }
  });

  itDb('creates a numbered migration scaffold', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'flowdoc-create-'));
    try {
      await writeFile(path.join(dir, '0001_baseline.sql'), '', 'utf8');
      const created = await createMigration('Add widgets', {migrationsDir: dir});
      expect(path.basename(created)).toBe('0002_add_widgets.sql');
    } finally {
      await rm(dir, {force: true, recursive: true});
    }
  });

  itDb('checks AUTO_MIGRATE startup behavior', async () => {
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

  itDb('creates an idempotent index led by the retention cutoff', () => {
    expect(up).toContain('CREATE INDEX IF NOT EXISTS flowdoc_transfers_created_at_idx');
    expect(up).toContain('ON flowdoc_transfers (created_at)');
  });

  itDb('drops the index idempotently on rollback', () => {
    expect(down).toContain('DROP INDEX IF EXISTS flowdoc_transfers_created_at_idx');
  });
});

describe('SQL statement splitter', () => {
  itDb('keeps semicolons inside strings, comments, and dollar quotes', () => {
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

  itDb('has no leaked test schemas', async () => {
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
