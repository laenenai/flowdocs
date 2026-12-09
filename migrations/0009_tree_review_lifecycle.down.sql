-- Reverse of 0009_tree_review_lifecycle. Drops review evidence, lifecycle
-- ledger objects, functions, and triggers. The tree structure columns owned by
-- 0008 are left to 0008_tree_v1.down.sql.

DROP TRIGGER IF EXISTS document_nodes_lifecycle ON document_nodes;
DO $triggers$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['document_tree_events','document_tree_snapshots',
    'tree_section_signoffs','tree_review_events',
    'tree_tombstones','tree_activity_corrections','tree_retention_receipts','tree_security_ledger'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_insert_only ON %I',table_name,table_name);
  END LOOP;
END
$triggers$;
DO $artifact_triggers$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['document_versions','comment_threads','comment_replies',
    'document_assets','document_asset_variants','document_translations','flowdoc_imports',
    'tree_section_signoffs','tree_review_events','tree_section_block_lock_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS tree_artifact_insert ON %I',table_name);
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['document_versions','comment_threads','comment_replies',
    'document_assets','document_asset_variants','document_translations',
    'tree_section_signoffs','tree_review_events','tree_section_block_lock_events'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS tree_artifact_delete ON %I',table_name);
  END LOOP;
END
$artifact_triggers$;
DROP TRIGGER IF EXISTS tree_artifact_insert ON document_tree_snapshots;
DROP FUNCTION IF EXISTS tree_artifact_row_insert();
DROP FUNCTION IF EXISTS tree_artifact_row_delete();
DROP FUNCTION IF EXISTS tree_snapshot_artifact_insert();
DROP FUNCTION IF EXISTS tree_retire_artifact(text,timestamptz,integer);
DROP FUNCTION IF EXISTS tree_retire_artifact(text,timestamptz);
DROP FUNCTION IF EXISTS tree_expire_tree_activity(timestamptz,integer,integer);
DROP FUNCTION IF EXISTS tree_register_artifact(text,text,text,text,text,boolean,timestamptz);
DROP FUNCTION IF EXISTS tree_activity_insert_only();
DROP FUNCTION IF EXISTS tree_mark_detached_content();
DROP FUNCTION IF EXISTS tree_privacy_approve_erasure(uuid,text,text,text,text);
DROP FUNCTION IF EXISTS tree_retention_destroy_content(text,timestamptz,integer,text,text);
DROP FUNCTION IF EXISTS tree_retention_set_controls(boolean,text,timestamptz);
DROP FUNCTION IF EXISTS tree_shred_document(text);
DROP FUNCTION IF EXISTS tree_security_ledger_touch_activity(text,text,text,text,jsonb);
DROP FUNCTION IF EXISTS tree_security_ledger_append(text,text,text,text,timestamptz,jsonb);
DROP TABLE IF EXISTS tree_section_block_lock_events;
DROP TABLE IF EXISTS tree_review_events;
DROP TABLE IF EXISTS tree_section_signoffs;
DROP TABLE IF EXISTS tree_retention_controls;
DROP TABLE IF EXISTS tree_security_ledger_state;
DROP TABLE IF EXISTS tree_security_ledger;
DROP TABLE IF EXISTS tree_artifact_copies;
DROP TABLE IF EXISTS tree_retention_receipts;
DROP TABLE IF EXISTS tree_activity_corrections;
DROP TABLE IF EXISTS tree_tombstones;
DROP TABLE IF EXISTS tree_erasure_requests;
DROP TABLE IF EXISTS tree_legal_holds;
