import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import {copyFile, mkdtemp, readdir, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Client} from 'pg';
import {afterAll, describe, expect, it} from 'vitest';
import {pool} from '../db.js';
import {runMigrations} from '../migrations.js';
import {isTreeContainer} from './tree-db.js';

const MIGRATIONS_DIR = new URL('../../../../migrations', import.meta.url).pathname;
const HISTORY_MIGRATION = '0015_document_tree_history.sql';

describe.skipIf(!TEST_DATABASE_URL)('tree history schema', () => {
  afterAll(async () => { await pool.end(); });

  it('creates the snapshot table and restricts tree-container deletion', async () => {
    const columns = await pool.query<{column_name: string}>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_tree_snapshots'
        ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'document_id', 'tree_version', 'source', 'snapshot',
      'actor_id', 'actor_name', 'created_at',
    ]);

    const container = randomUUID();
    const content = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO documents (id, bucket, key, title) VALUES
           ($1, 'default', $2, 'Tree'), ($3, 'default', $4, 'Content')`,
        [container, `schema/${container}`, content, `schema/${content}`],
      );
      await client.query('INSERT INTO document_trees (document_id) VALUES ($1)', [container]);
      // The rejected DELETE aborts the transaction, so probe the RESTRICT FK
      // inside a savepoint and roll back to it: the same client keeps the
      // uncommitted rows and stays usable for the isTreeContainer reads.
      await client.query('SAVEPOINT fk_probe');
      await expect(
        client.query('DELETE FROM documents WHERE id = $1', [container]),
      ).rejects.toMatchObject({code: '23503'});
      await client.query('ROLLBACK TO SAVEPOINT fk_probe');
      expect(await isTreeContainer(container, client)).toBe(true);
      expect(await isTreeContainer(content, client)).toBe(false);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('backfill 0015 snapshots and adds restrictive foreign keys', async () => {
    const schema = `tree_history_test_${randomUUID().replaceAll('-', '_')}`;
    const client = new Client({connectionString: TEST_DATABASE_URL});
    await client.connect();
    const migrationsDir = await mkdtemp(
      path.join(tmpdir(), 'flowdoc-tree-history-migrations-'),
    );
    try {
      await client.query(`CREATE SCHEMA "${schema}"`);
      const migrationNames = (await readdir(MIGRATIONS_DIR))
        .filter(
          (name) =>
            /^\d{4}_.+\.sql$/.test(name) &&
            !name.endsWith('.down.sql') &&
            Number(name.slice(0, 4)) <= 14,
        )
        .sort();
      for (const name of migrationNames) {
        await copyFile(
          path.join(MIGRATIONS_DIR, name),
          path.join(migrationsDir, name),
        );
      }
      const migrationOptions = {
        connectionString: TEST_DATABASE_URL,
        migrationsDir,
        schema,
      };
      const before = await runMigrations(migrationOptions);
      expect(before.applied).toHaveLength(14);

      await client.query(`SET search_path TO "${schema}"`);
      const container = randomUUID();
      const rootContent = randomUUID();
      const childContent = randomUUID();
      const root = randomUUID();
      const child = randomUUID();
      await client.query(
        `INSERT INTO documents (id, bucket, key, title) VALUES
           ($1, 'default', $2, 'Tree'),
           ($3, 'default', $4, 'Root content'),
           ($5, 'default', $6, 'Child content')`,
        [
          container,
          `migration/${container}`,
          rootContent,
          `migration/${rootContent}`,
          childContent,
          `migration/${childContent}`,
        ],
      );
      await client.query(
        'INSERT INTO document_trees (document_id, tree_version) VALUES ($1, 3)',
        [container],
      );
      const rootAcl = {owner: ['read', 'edit', 'manage_tree'], viewer: ['read']};
      const childAcl = {editor: ['read', 'edit'], commenter: ['read', 'comment']};
      await client.query(
        `INSERT INTO document_nodes
           (id, document_id, parent_id, position, kind, label, content_document_id, acl)
         VALUES ($1, $2, NULL, 2, 'section', 'Root section', $3, $4::jsonb)`,
        [root, container, rootContent, JSON.stringify(rootAcl)],
      );
      await client.query(
        `INSERT INTO document_nodes
           (id, document_id, parent_id, position, kind, label, content_document_id, acl)
         VALUES ($1, $2, $3, 9, 'section', 'Child section', $4, $5::jsonb)`,
        [child, container, root, childContent, JSON.stringify(childAcl)],
      );
      await client.query(
        `INSERT INTO document_tree_events
           (id, document_id, tree_version, type, node_id, parent_id, position, payload, actor_id, actor_name)
         VALUES
           ($1, $2, 3, 'tree.node.moved', $3, $4, 9, '{"actor":"migration"}'::jsonb, 'actor-1', 'Migration Tester')`,
        [randomUUID(), container, child, root],
      );

      await copyFile(
        path.join(MIGRATIONS_DIR, HISTORY_MIGRATION),
        path.join(migrationsDir, HISTORY_MIGRATION),
      );
      const after = await runMigrations(migrationOptions);
      expect(after.applied).toEqual([HISTORY_MIGRATION]);

      const snapshots = await client.query<{
        tree_version: string;
        source: string;
        snapshot: unknown;
      }>(
        `SELECT tree_version, source, snapshot
           FROM document_tree_snapshots WHERE document_id = $1`,
        [container],
      );
      expect(snapshots.rows).toHaveLength(1);
      expect(snapshots.rows[0]).toMatchObject({
        tree_version: '3',
        source: 'backfill',
      });
      expect(snapshots.rows[0]?.snapshot).toEqual({
        schema: 1,
        rootId: root,
        nodes: [
          {
            id: root,
            parentId: null,
            position: 2,
            kind: 'section',
            label: 'Root section',
            contentDocumentId: rootContent,
            acl: rootAcl,
          },
          {
            id: child,
            parentId: root,
            position: 9,
            kind: 'section',
            label: 'Child section',
            contentDocumentId: childContent,
            acl: childAcl,
          },
        ],
      });

      await expect(
        client.query('DELETE FROM documents WHERE id = $1', [container]),
      ).rejects.toMatchObject({code: '23503'});
      await expect(
        client.query('DELETE FROM document_trees WHERE document_id = $1', [container]),
      ).rejects.toMatchObject({code: '23503'});
      await expect(
        client.query('DELETE FROM documents WHERE id = $1', [childContent]),
      ).rejects.toMatchObject({code: '23503'});
    } finally {
      await rm(migrationsDir, {force: true, recursive: true});
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    }
  });

  it('adds nullable host content, exact pins, migration states, and unique retained bonds', async () => {
    const columns = await pool.query<{column_name: string; is_nullable: string}>(
      `SELECT column_name, is_nullable FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name IN ('document_trees', 'document_nodes')
          AND column_name IN (
            'template_id', 'template_version', 'template_manifest_hash',
            'migration_state', 'content_document_id', 'content',
            'placement_key', 'section_type_key'
          )
        ORDER BY table_name, ordinal_position`,
    );
    expect(columns.rows).toEqual(expect.arrayContaining([
      {column_name: 'template_id', is_nullable: 'YES'},
      {column_name: 'template_version', is_nullable: 'YES'},
      {column_name: 'template_manifest_hash', is_nullable: 'YES'},
      {column_name: 'migration_state', is_nullable: 'YES'},
      {column_name: 'content_document_id', is_nullable: 'YES'},
      {column_name: 'content', is_nullable: 'YES'},
      {column_name: 'placement_key', is_nullable: 'YES'},
      {column_name: 'section_type_key', is_nullable: 'YES'},
    ]));
    const markerColumns = await pool.query<{column_name: string}>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND table_name = 'document_tree_content'
        ORDER BY ordinal_position`,
    );
    expect(markerColumns.rows.map((row) => row.column_name)).toEqual([
      'content_document_id', 'tree_document_id', 'created_at', 'detached_at',
    ]);

    const container = randomUUID();
    const content = randomUUID();
    const root = randomUUID();
    const host = randomUUID();
    const client = await pool.connect();
    const savepoint = async (name: string, operation: () => Promise<unknown>) => {
      await client.query(`SAVEPOINT ${name}`);
      await expect(operation()).rejects.toMatchObject({code: '23514'});
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    };
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO documents (id, bucket, key, title) VALUES
          ($1, 'default', $2, 'Tree'), ($3, 'default', $4, 'Content')`,
        [container, `blueprint/${container}`, content, `blueprint/${content}`],
      );
      await client.query(
        `INSERT INTO document_trees
          (document_id, template_id, template_version, template_manifest_hash, migration_state)
         VALUES ($1, 'acme/tree', '1.0.0', 'sha256:tree', 'complete')`,
        [container],
      );
      await client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, kind, label, content_document_id,
           content, placement_key, section_type_key, acl)
         VALUES ($1, $2, NULL, 0, 'section', 'Root', $3, $4::jsonb, 'root', 'document', '{}')`,
        [root, container, content, JSON.stringify({kind: 'document', template: null})],
      );
      await client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, kind, label, content_document_id,
           content, placement_key, section_type_key, acl)
         VALUES ($1, $2, $3, 0, 'section', 'Host', NULL, $4::jsonb, 'work', 'work', '{}')`,
        [host, container, root, JSON.stringify({
          kind: 'host', hostType: 'tasks', hostConfig: {view: 'board'},
        })],
      );
      await client.query(
        `INSERT INTO document_tree_content (content_document_id, tree_document_id)
         VALUES ($1, $2)`,
        [content, container],
      );

      await savepoint(
        'document_without_id',
        () => client.query(
          `UPDATE document_nodes SET content_document_id = NULL WHERE id = $1`,
          [root],
        ),
      );
      await savepoint(
        'host_with_id',
        () => client.query(
          `UPDATE document_nodes SET content_document_id = $2 WHERE id = $1`,
          [host, content],
        ),
      );
      await savepoint(
        'unknown_content_kind',
        () => client.query(
          `UPDATE document_nodes SET content = '{"kind":"future"}'::jsonb WHERE id = $1`,
          [host],
        ),
      );
      await savepoint(
        'invalid_migration_state',
        () => client.query(
          `UPDATE document_trees SET migration_state = 'migrated' WHERE document_id = $1`,
          [container],
        ),
      );
      await savepoint(
        'partial_template_pin',
        () => client.query(
          `UPDATE document_trees SET template_manifest_hash = NULL WHERE document_id = $1`,
          [container],
        ),
      );
      await client.query('SAVEPOINT duplicate_bond');
      await expect(client.query(
        `INSERT INTO document_tree_content (content_document_id, tree_document_id)
         VALUES ($1, $2)`,
        [content, container],
      )).rejects.toMatchObject({code: '23505'});
      await client.query('ROLLBACK TO SAVEPOINT duplicate_bond');
      await client.query('SAVEPOINT duplicate_root');
      await expect(client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, label, content)
         VALUES ($1, $2, NULL, 0, 'Another root', '{"kind":"host","hostType":"x","hostConfig":{}}')`,
        [randomUUID(), container],
      )).rejects.toMatchObject({code: '23505'});
      await client.query('ROLLBACK TO SAVEPOINT duplicate_root');
      await client.query('SAVEPOINT duplicate_position');
      await expect(client.query(
        `INSERT INTO document_nodes
          (id, document_id, parent_id, position, label, content)
         VALUES ($1, $2, $3, 0, 'Another host', '{"kind":"host","hostType":"x","hostConfig":{}}')`,
        [randomUUID(), container, root],
      )).rejects.toMatchObject({code: '23505'});
      await client.query('ROLLBACK TO SAVEPOINT duplicate_position');

      const nullable = await client.query<{migration_state: string | null}>(
        `SELECT migration_state FROM document_trees WHERE document_id = $1`,
        [container],
      );
      expect(nullable.rows[0]?.migration_state).toBe('complete');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('accepts each deliberate snapshot source and keeps pre-cutover NULL legacy state', async () => {
    const container = randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'Legacy')`,
        [container, `blueprint/${container}`],
      );
      await client.query('INSERT INTO document_trees (document_id) VALUES ($1)', [container]);
      for (const state of ['pending', 'running', 'complete', 'failed', 'unrepresentable']) {
        const result = await client.query<{migration_state: string}>(
          `UPDATE document_trees SET migration_state = $2
            WHERE document_id = $1 RETURNING migration_state`,
          [container, state],
        );
        expect(result.rows[0]?.migration_state).toBe(state);
      }
      await client.query(
        `UPDATE document_trees SET migration_state = NULL WHERE document_id = $1`,
        [container],
      );
      await client.query(
        `INSERT INTO document_tree_snapshots
          (document_id, tree_version, source, snapshot)
         VALUES ($1, 1, 'instantiate', '{}'), ($1, 2, 'migration', '{}')`,
        [container],
      );
      const stored = await client.query<{
        migration_state: string | null;
        template_id: string | null;
        sources: string[];
      }>(
        `SELECT t.migration_state, t.template_id,
                array_agg(s.source ORDER BY s.tree_version) AS sources
           FROM document_trees t
           JOIN document_tree_snapshots s ON s.document_id = t.document_id
          WHERE t.document_id = $1
          GROUP BY t.document_id, t.migration_state, t.template_id`,
        [container],
      );
      expect(stored.rows[0]).toMatchObject({
        migration_state: null,
        template_id: null,
        sources: ['instantiate', 'migration'],
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
