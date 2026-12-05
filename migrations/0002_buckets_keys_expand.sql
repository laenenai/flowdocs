-- flowdoc:no-transaction
--
-- Expand phase: add nullable address columns, backfill in small committed
-- batches, and build indexes concurrently. Constraints are tightened in
-- 0003_buckets_keys_constraints.sql.

CREATE TABLE IF NOT EXISTS buckets (
  name         text PRIMARY KEY,
  display_name text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text
);

INSERT INTO buckets (name) VALUES ('default')
ON CONFLICT (name) DO NOTHING;

ALTER TABLE documents ADD COLUMN IF NOT EXISTS bucket text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS key    text;

-- Batched backfills keep each lock short. The procedure commits between
-- batches, which is why this file runs without an outer transaction.
CREATE OR REPLACE PROCEDURE flowdoc_backfill_document_addresses()
LANGUAGE plpgsql AS $$
DECLARE
  updated integer;
BEGIN
  LOOP
    UPDATE documents
       SET bucket = 'default'
     WHERE ctid IN (
       SELECT ctid FROM documents
        WHERE bucket IS NULL
        LIMIT 1000
        FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS updated = ROW_COUNT;
    COMMIT;
    EXIT WHEN updated = 0;
  END LOOP;

  LOOP
    UPDATE documents
       SET key = id
     WHERE ctid IN (
       SELECT ctid FROM documents
        WHERE key IS NULL
        LIMIT 1000
        FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS updated = ROW_COUNT;
    COMMIT;
    EXIT WHEN updated = 0;
  END LOOP;
END $$;

CALL flowdoc_backfill_document_addresses();
DROP PROCEDURE flowdoc_backfill_document_addresses();

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS documents_bucket_key_idx
  ON documents (bucket, key);

CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_bucket_key_pattern_idx
  ON documents (bucket, key text_pattern_ops);

CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_bucket_updated_idx
  ON documents (bucket, updated_at DESC);
