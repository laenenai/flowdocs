DROP INDEX IF EXISTS documents_bucket_updated_idx;
DROP INDEX IF EXISTS documents_bucket_key_pattern_idx;
DROP INDEX IF EXISTS documents_bucket_key_idx;
ALTER TABLE documents DROP COLUMN IF EXISTS key;
ALTER TABLE documents DROP COLUMN IF EXISTS bucket;
DROP TABLE IF EXISTS buckets;
