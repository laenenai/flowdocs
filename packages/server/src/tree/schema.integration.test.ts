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
});
