import {pool} from '../db.js';

/** Removes tree fixtures in FK order: snapshots/events/nodes before the tree, documents last. */
export async function deleteTreeFixtures(documentIds: string[]): Promise<void> {
  await pool.query(
    'DELETE FROM document_tree_content WHERE tree_document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_tree_snapshots WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_tree_events WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_nodes WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query(
    'DELETE FROM document_trees WHERE document_id = ANY($1::text[])',
    [documentIds],
  );
  await pool.query('DELETE FROM documents WHERE id = ANY($1::text[])', [documentIds]);
}
