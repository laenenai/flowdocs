-- Restore the pre-0010 shape: created_at ordering, cascade template deletion,
-- and no durable acceptance invalidation.

ALTER TABLE templates
  DROP CONSTRAINT IF EXISTS templates_bucket_fkey;
ALTER TABLE templates
  ADD CONSTRAINT templates_bucket_fkey
  FOREIGN KEY (bucket) REFERENCES buckets(name) ON DELETE CASCADE;

DROP INDEX IF EXISTS comment_blocking_events_seq_idx;
CREATE INDEX IF NOT EXISTS comment_blocking_events_thread_idx
  ON comment_blocking_events (document_id, thread_id, created_at DESC);

DROP INDEX IF EXISTS document_status_events_seq_idx;
CREATE INDEX IF NOT EXISTS document_status_events_latest_idx
  ON document_status_events (document_id, created_at DESC);

DROP INDEX IF EXISTS document_block_signoffs_seq_idx;
CREATE INDEX IF NOT EXISTS document_block_signoffs_latest_idx
  ON document_block_signoffs (document_id, block_id, stage, created_at DESC);

ALTER TABLE documents
  DROP COLUMN IF EXISTS acceptance_invalidated_at;

ALTER TABLE comment_blocking_events
  DROP COLUMN IF EXISTS seq;

ALTER TABLE document_status_events
  DROP COLUMN IF EXISTS seq;

ALTER TABLE document_block_signoffs
  DROP COLUMN IF EXISTS seq;
