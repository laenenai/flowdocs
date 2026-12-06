-- Multi-instance persistence: merge state, per-document history ordering, and
-- content fingerprints used to dedupe coalesced remote edits. Existing rows
-- are backfilled so every version gets a stable, gap-free sequence number.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS state_vector bytea,
  ADD COLUMN IF NOT EXISTS state_revision bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS history_seq bigint NOT NULL DEFAULT 0;

ALTER TABLE document_versions
  ADD COLUMN IF NOT EXISTS version_seq bigint,
  ADD COLUMN IF NOT EXISTS state_sha256 text,
  ADD COLUMN IF NOT EXISTS instance_id text;

UPDATE document_versions v
   SET version_seq = numbered.seq
  FROM (
    SELECT id,
           row_number() OVER (PARTITION BY document_id ORDER BY created_at ASC, id ASC) AS seq
      FROM document_versions
  ) AS numbered
 WHERE v.id = numbered.id AND v.version_seq IS NULL;

UPDATE documents d
   SET history_seq = COALESCE(
     (SELECT max(v.version_seq) FROM document_versions v WHERE v.document_id = d.id),
     0
   );

ALTER TABLE document_versions ALTER COLUMN version_seq SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_document_seq_idx
  ON document_versions (document_id, version_seq);
CREATE UNIQUE INDEX IF NOT EXISTS document_versions_document_state_sha256_idx
  ON document_versions (document_id, state_sha256)
  WHERE state_sha256 IS NOT NULL;
