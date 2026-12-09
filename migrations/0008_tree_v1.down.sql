-- Reverse of 0008_tree_v1. Tree tables drop before the multi-instance columns
-- and document columns they depend on.

DROP TABLE IF EXISTS tree_section_blocks;
DROP TABLE IF EXISTS document_tree_snapshots;
DROP TABLE IF EXISTS document_tree_events;
DROP TABLE IF EXISTS document_tree_content;
DROP TABLE IF EXISTS document_nodes;
DROP TABLE IF EXISTS document_trees;

ALTER TABLE comment_threads
  DROP COLUMN IF EXISTS block_id;

DROP INDEX IF EXISTS document_versions_document_state_sha256_idx;
DROP INDEX IF EXISTS document_versions_document_seq_idx;
ALTER TABLE document_versions
  DROP COLUMN IF EXISTS instance_id,
  DROP COLUMN IF EXISTS state_sha256,
  DROP COLUMN IF EXISTS version_seq;

ALTER TABLE documents
  DROP COLUMN IF EXISTS history_seq,
  DROP COLUMN IF EXISTS state_revision,
  DROP COLUMN IF EXISTS state_vector,
  DROP COLUMN IF EXISTS created_by_name,
  DROP COLUMN IF EXISTS created_by;
