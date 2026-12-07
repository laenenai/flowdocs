-- Reverse 0015: drop the snapshot table and restore the cascading tree
-- foreign keys (the spike's original behaviour).

DROP TABLE IF EXISTS document_tree_snapshots;

ALTER TABLE document_trees
  DROP CONSTRAINT IF EXISTS document_trees_document_id_fkey;
ALTER TABLE document_trees
  ADD CONSTRAINT document_trees_document_id_fkey
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE;

ALTER TABLE document_tree_events
  DROP CONSTRAINT IF EXISTS document_tree_events_document_id_fkey;
ALTER TABLE document_tree_events
  ADD CONSTRAINT document_tree_events_document_id_fkey
  FOREIGN KEY (document_id) REFERENCES document_trees(document_id) ON DELETE CASCADE;

ALTER TABLE document_nodes
  DROP CONSTRAINT IF EXISTS document_nodes_content_document_id_fkey;
ALTER TABLE document_nodes
  ADD CONSTRAINT document_nodes_content_document_id_fkey
  FOREIGN KEY (content_document_id) REFERENCES documents(id) ON DELETE CASCADE;
