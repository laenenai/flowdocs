DROP TRIGGER IF EXISTS document_nodes_lifecycle ON document_nodes;
DO $triggers$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['document_tree_events','document_tree_snapshots',
    'tree_tombstones','tree_activity_corrections','tree_retention_receipts','tree_security_ledger'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_insert_only ON %I',table_name,table_name);
  END LOOP;
END
$triggers$;
DROP FUNCTION IF EXISTS tree_activity_insert_only();
DROP FUNCTION IF EXISTS tree_mark_detached_content();
DROP FUNCTION IF EXISTS tree_privacy_approve_erasure(uuid,text,text,text,text);
DROP FUNCTION IF EXISTS tree_retention_destroy_content(text,timestamptz,integer,text,text);
DROP FUNCTION IF EXISTS tree_shred_document(text);
DROP FUNCTION IF EXISTS tree_security_ledger_touch_activity(text,text,text,text,jsonb);
DROP FUNCTION IF EXISTS tree_security_ledger_append(text,text,text,text,timestamptz,jsonb);
DROP TABLE IF EXISTS tree_security_ledger_state;
DROP TABLE IF EXISTS tree_security_ledger;
DROP TABLE IF EXISTS tree_artifact_copies;
DROP TABLE IF EXISTS tree_retention_receipts;
DROP TABLE IF EXISTS tree_activity_corrections;
DROP TABLE IF EXISTS tree_tombstones;
DROP TABLE IF EXISTS tree_erasure_requests;
DROP TABLE IF EXISTS tree_legal_holds;
ALTER TABLE document_tree_content DROP COLUMN IF EXISTS detached_at;
ALTER TABLE document_trees DROP COLUMN IF EXISTS closed_at;
