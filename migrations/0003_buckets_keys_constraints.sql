-- Contract phase: every document now has a bucket and a key.
--
-- The backfill in 0002 has committed, so these locks are short and no rows
-- should remain NULL. If one does, fail loudly instead of silently assigning
-- an address the user did not choose.

ALTER TABLE documents ALTER COLUMN bucket SET DEFAULT 'default';
ALTER TABLE documents ALTER COLUMN bucket SET NOT NULL;
ALTER TABLE documents ALTER COLUMN key SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'documents_bucket_fkey'
  ) THEN
    ALTER TABLE documents
      ADD CONSTRAINT documents_bucket_fkey
      FOREIGN KEY (bucket) REFERENCES buckets(name);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS document_moves (
  document_id  text NOT NULL,
  from_bucket  text NOT NULL,
  from_key     text NOT NULL,
  to_bucket    text NOT NULL,
  to_key       text NOT NULL,
  actor_id     text NOT NULL,
  actor_name   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_moves_document_idx
  ON document_moves (document_id, created_at DESC);
