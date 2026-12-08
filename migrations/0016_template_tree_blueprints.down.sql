-- Pre-cutover rollback only. A pinned, described, migrating, or retained tree
-- must go through the reviewed forward recovery path, never an ACL-losing down.

DO $$
DECLARE
  cutover boolean;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'document_trees' AND column_name = 'template_id'
  ) THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM document_trees WHERE template_id IS NOT NULL OR migration_state IS NOT NULL)'
      INTO cutover;
    IF cutover THEN
      RAISE EXCEPTION '0016 down migration is permitted only before tree blueprint cutover';
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'document_nodes' AND column_name = 'content'
  ) THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM document_nodes WHERE content IS NOT NULL)'
      INTO cutover;
    IF cutover THEN
      RAISE EXCEPTION '0016 down migration is permitted only before tree blueprint cutover';
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = 'document_tree_content'
  ) THEN
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM document_tree_content)' INTO cutover;
    IF cutover THEN
      RAISE EXCEPTION '0016 down migration is permitted only before tree blueprint cutover';
    END IF;
  END IF;
END
$$;

ALTER TABLE document_tree_snapshots
  DROP CONSTRAINT IF EXISTS document_tree_snapshots_source_check;
ALTER TABLE document_tree_snapshots
  ADD CONSTRAINT document_tree_snapshots_source_check CHECK (
    source IN ('mutation', 'backfill', 'restore')
  );

DROP TABLE IF EXISTS document_tree_migration_evidence;
DROP TABLE IF EXISTS document_tree_content;
DROP INDEX IF EXISTS document_nodes_content_document_unique_idx;

ALTER TABLE document_nodes
  DROP CONSTRAINT IF EXISTS document_nodes_content_kind_check,
  DROP CONSTRAINT IF EXISTS document_nodes_legacy_provenance_check,
  DROP COLUMN IF EXISTS content,
  DROP COLUMN IF EXISTS placement_key,
  DROP COLUMN IF EXISTS section_type_key;

ALTER TABLE document_nodes
  ALTER COLUMN content_document_id SET NOT NULL;

ALTER TABLE document_trees
  DROP CONSTRAINT IF EXISTS document_trees_template_pin_check,
  DROP CONSTRAINT IF EXISTS document_trees_migration_state_check,
  DROP COLUMN IF EXISTS template_id,
  DROP COLUMN IF EXISTS template_version,
  DROP COLUMN IF EXISTS template_manifest_hash,
  DROP COLUMN IF EXISTS migration_diff,
  DROP COLUMN IF EXISTS migration_diff_hash,
  DROP COLUMN IF EXISTS migration_state;
