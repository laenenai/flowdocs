-- Reverse of 0007_multi_instance; idempotent for rollback tooling.

DROP INDEX IF EXISTS document_versions_document_state_sha256_idx;
DROP INDEX IF EXISTS document_versions_document_seq_idx;

ALTER TABLE document_versions
  DROP COLUMN IF EXISTS version_seq,
  DROP COLUMN IF EXISTS state_sha256,
  DROP COLUMN IF EXISTS instance_id;

ALTER TABLE documents
  DROP COLUMN IF EXISTS state_vector,
  DROP COLUMN IF EXISTS state_revision,
  DROP COLUMN IF EXISTS history_seq;
