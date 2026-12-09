import {TEST_DATABASE_URL} from '../flowdoc/postgres-integration-env.js';
import {randomUUID} from 'node:crypto';
import {afterAll, describe, expect, it} from 'vitest';
import {pool} from '../db.js';

function uuid(): string {
  return randomUUID();
}

async function insertTree(): Promise<{treeId: string; nodeId: string}> {
  const treeId = uuid();
  const nodeId = uuid();
  await pool.query(
    `INSERT INTO documents (id, bucket, key, title) VALUES ($1, 'default', $2, 'Tree')`,
    [treeId, `schema/${treeId}`],
  );
  await pool.query(`INSERT INTO document_trees (document_id) VALUES ($1)`, [treeId]);
  await pool.query(
    `INSERT INTO document_nodes
       (id, document_id, parent_id, position, kind, label, acl)
     VALUES ($1, $2, NULL, 0, 'section', 'Root', '{}'::jsonb)`,
    [nodeId, treeId],
  );
  return {treeId, nodeId};
}

async function cleanupTree(treeId: string): Promise<void> {
  await pool.query('DELETE FROM tree_review_events WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM tree_section_signoffs WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM tree_section_block_lock_events WHERE tree_document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_nodes WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM document_trees WHERE document_id = $1', [treeId]);
  await pool.query('DELETE FROM documents WHERE id = $1', [treeId]);
}

describe.skipIf(!TEST_DATABASE_URL)('tree v1 schema', () => {
  afterAll(async () => {
    await pool.end();
  });

  it('keys tree_section_blocks by tree/node/block and node block_key', async () => {
    const constraints = await pool.query<{conname: string; definition: string}>(
      `SELECT conname, pg_get_constraintdef(oid) AS definition
         FROM pg_constraint
        WHERE conrelid = 'tree_section_blocks'::regclass
        ORDER BY conname`,
    );
    const primary = constraints.rows.find((row) => row.conname === 'tree_section_blocks_pkey');
    expect(primary?.definition).toContain('(tree_document_id, node_id, block_id)');
    const unique = constraints.rows.find((row) =>
      row.definition.includes('UNIQUE (node_id, block_key)'),
    );
    expect(unique).toBeDefined();
  });

  it('keeps sign-off node ids after node removal (no document_nodes foreign key)', async () => {
    const {treeId, nodeId} = await insertTree();
    try {
      const fks = await pool.query<{definition: string}>(
        `SELECT pg_get_constraintdef(oid) AS definition
           FROM pg_constraint
          WHERE conrelid = 'tree_section_signoffs'::regclass
            AND contype = 'f'`,
      );
      expect(fks.rows.map((row) => row.definition)).not.toEqual(
        expect.arrayContaining([expect.stringContaining('document_nodes')]),
      );
      await pool.query(
        `INSERT INTO tree_section_signoffs
           (tree_document_id, node_id, decision, digest, workflow_id,
            workflow_version, actor_id, actor_name)
         VALUES ($1, $2, 'accept', $3, 'flowdoc/single-review', 1, 'u1', 'Ada')`,
        [treeId, nodeId, 'a'.repeat(64)],
      );
      await pool.query('DELETE FROM document_nodes WHERE id = $1', [nodeId]);
      const rows = await pool.query(
        `SELECT node_id FROM tree_section_signoffs WHERE tree_document_id = $1`,
        [treeId],
      );
      expect(rows.rows).toEqual([{node_id: nodeId}]);
    } finally {
      await cleanupTree(treeId);
    }
  });

  it('rejects snapshots that are not tagged tree-snapshot version 1', async () => {
    const {treeId} = await insertTree();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const savepoint = async (name: string, snapshot: unknown) => {
        await client.query(`SAVEPOINT ${name}`);
        await expect(
          client.query(
            `INSERT INTO document_tree_snapshots
               (document_id, tree_version, source, snapshot)
             VALUES ($1, $2, 'mutation', $3::jsonb)`,
            [treeId, 1, JSON.stringify(snapshot)],
          ),
        ).rejects.toMatchObject({code: '23514'});
        await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
      };
      await savepoint('missing_kind', {version: 1, nodes: []});
      await savepoint('wrong_version', {kind: 'tree-snapshot', version: 2, nodes: []});
      await savepoint('wrong_kind', {kind: 'document-snapshot', version: 1, nodes: []});
      await client.query(
        `INSERT INTO document_tree_snapshots
           (document_id, tree_version, source, snapshot)
         VALUES ($1, 1, 'mutation', $2::jsonb)`,
        [treeId, JSON.stringify({kind: 'tree-snapshot', version: 1, nodes: []})],
      );
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await cleanupTree(treeId);
    }
  });

  it('rejects review UPDATE and DELETE for the runtime role', async () => {
    const {treeId, nodeId} = await insertTree();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO tree_section_signoffs
           (tree_document_id, node_id, decision, digest, workflow_id,
            workflow_version, actor_id, actor_name)
         VALUES ($1, $2, 'accept', $3, 'flowdoc/single-review', 1, 'u1', 'Ada')`,
        [treeId, nodeId, 'b'.repeat(64)],
      );
      await client.query(
        `INSERT INTO tree_review_events
           (tree_document_id, node_ids, transition, actor_id, actor_name)
         VALUES ($1, ARRAY[$2]::text[], 'submit', 'u1', 'Ada')`,
        [treeId, nodeId],
      );
      await client.query('SET LOCAL ROLE flowdoc_tree_runtime');
      for (const table of ['tree_section_signoffs', 'tree_review_events']) {
        await client.query(`SAVEPOINT review_${table}_update`);
        await expect(
          client.query(`UPDATE ${table} SET actor_name = 'Mallory'`),
        ).rejects.toThrow(/insert-only|permission denied/i);
        await client.query(`ROLLBACK TO SAVEPOINT review_${table}_update`);
        await client.query(`SAVEPOINT review_${table}_delete`);
        await expect(client.query(`DELETE FROM ${table}`)).rejects.toThrow(
          /insert-only|permission denied/i,
        );
        await client.query(`ROLLBACK TO SAVEPOINT review_${table}_delete`);
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await cleanupTree(treeId);
    }
  });
});
