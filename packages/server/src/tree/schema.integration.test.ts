import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import {afterAll, describe, expect, it} from 'vitest';
import {pool} from '../db.js';
import {isTreeContainer} from './tree-db.js';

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
});
