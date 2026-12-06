-- Reverse of 0008_document_workflow. Tables drop in reverse dependency order
-- (events and sign-offs reference document_blocks only by id, but their
-- document foreign keys go first anyway); the comment columns drop last.

DROP TABLE IF EXISTS document_status_events;
DROP TABLE IF EXISTS document_block_signoffs;
DROP TABLE IF EXISTS document_blocks;

ALTER TABLE comment_threads
  DROP COLUMN IF EXISTS blocking_marked_at,
  DROP COLUMN IF EXISTS blocking_marked_by,
  DROP COLUMN IF EXISTS blocking,
  DROP COLUMN IF EXISTS block_id;

ALTER TABLE documents
  DROP COLUMN IF EXISTS created_by_name,
  DROP COLUMN IF EXISTS created_by,
  DROP COLUMN IF EXISTS template_version,
  DROP COLUMN IF EXISTS template_id;
