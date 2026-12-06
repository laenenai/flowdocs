-- Monotonic lifecycle ordering and durable acceptance invalidation.
--
-- `created_at` defaults to transaction start (`now()`), so a transaction that
-- starts before another but commits after it can sort earlier and mask a later
-- change request or reopen. Identity `seq` columns are assigned when the row is
-- inserted under the document row lock, which makes them follow commit order.
--
-- `documents.acceptance_invalidated_at` records the first observed post-accept
-- digest mismatch. It keeps a document `reopened` even if an edit is undone
-- before a reviewer accepts the new content; a new accept clears it.
--
-- The template FK becomes RESTRICT: deleting a bucket must never orphan or
-- cascade-delete the pinned template a document still references.

ALTER TABLE document_block_signoffs
  ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;

ALTER TABLE document_status_events
  ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;

ALTER TABLE comment_blocking_events
  ADD COLUMN IF NOT EXISTS seq bigint GENERATED ALWAYS AS IDENTITY;

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS acceptance_invalidated_at timestamptz;

DROP INDEX IF EXISTS document_block_signoffs_latest_idx;
CREATE INDEX IF NOT EXISTS document_block_signoffs_seq_idx
  ON document_block_signoffs (document_id, block_id, stage, seq DESC);

DROP INDEX IF EXISTS document_status_events_latest_idx;
CREATE INDEX IF NOT EXISTS document_status_events_seq_idx
  ON document_status_events (document_id, seq DESC);

DROP INDEX IF EXISTS comment_blocking_events_thread_idx;
CREATE INDEX IF NOT EXISTS comment_blocking_events_seq_idx
  ON comment_blocking_events (document_id, thread_id, seq DESC);

ALTER TABLE templates
  DROP CONSTRAINT IF EXISTS templates_bucket_fkey;
ALTER TABLE templates
  ADD CONSTRAINT templates_bucket_fkey
  FOREIGN KEY (bucket) REFERENCES buckets(name) ON DELETE RESTRICT;
