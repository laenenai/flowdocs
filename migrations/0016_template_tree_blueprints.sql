-- Standalone schema-3 tree pins, stable content bonds, and migration progress.
-- Existing rows retain NULL descriptor/provenance/migration state until the
-- separately reviewed cutover; this migration itself performs no ACL mapping.

ALTER TABLE document_trees
  ADD COLUMN IF NOT EXISTS template_id text,
  ADD COLUMN IF NOT EXISTS template_version text,
  ADD COLUMN IF NOT EXISTS template_manifest_hash text,
  ADD COLUMN IF NOT EXISTS migration_state text,
  ADD COLUMN IF NOT EXISTS migration_diff jsonb,
  ADD COLUMN IF NOT EXISTS migration_diff_hash text;

ALTER TABLE document_trees
  DROP CONSTRAINT IF EXISTS document_trees_template_pin_check;
ALTER TABLE document_trees
  ADD CONSTRAINT document_trees_template_pin_check CHECK (
    (template_id IS NULL AND template_version IS NULL AND template_manifest_hash IS NULL)
    OR
    (template_id IS NOT NULL AND template_version IS NOT NULL AND template_manifest_hash IS NOT NULL)
  );

ALTER TABLE document_trees
  DROP CONSTRAINT IF EXISTS document_trees_migration_state_check;
ALTER TABLE document_trees
  ADD CONSTRAINT document_trees_migration_state_check CHECK (
    migration_state IS NULL OR migration_state IN
      ('pending', 'running', 'complete', 'failed', 'unrepresentable')
  );

ALTER TABLE document_nodes
  ALTER COLUMN content_document_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS content jsonb,
  ADD COLUMN IF NOT EXISTS placement_key text,
  ADD COLUMN IF NOT EXISTS section_type_key text;

ALTER TABLE document_nodes
  DROP CONSTRAINT IF EXISTS document_nodes_content_kind_check;
ALTER TABLE document_nodes
  ADD CONSTRAINT document_nodes_content_kind_check CHECK (
    content IS NULL
    OR (content->>'kind' = 'document' AND content_document_id IS NOT NULL)
    OR (content->>'kind' = 'host' AND content_document_id IS NULL)
  );

ALTER TABLE document_nodes
  DROP CONSTRAINT IF EXISTS document_nodes_legacy_provenance_check;
ALTER TABLE document_nodes
  ADD CONSTRAINT document_nodes_legacy_provenance_check CHECK (
    content IS NOT NULL OR (placement_key IS NULL AND section_type_key IS NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS document_nodes_content_document_unique_idx
  ON document_nodes (content_document_id)
  WHERE content_document_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS document_tree_content (
  content_document_id text PRIMARY KEY REFERENCES documents(id) ON DELETE RESTRICT,
  tree_document_id text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_tree_content_tree_idx
  ON document_tree_content (tree_document_id, content_document_id);

-- Signed issuer evidence and the owner-visible diff stay service/owner data;
-- neither is ever emitted as a notification, metric label, or non-owner DTO.
CREATE TABLE IF NOT EXISTS document_tree_migration_evidence (
  document_id text PRIMARY KEY REFERENCES document_trees(document_id) ON DELETE CASCADE,
  evidence jsonb,
  assignments jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE document_tree_snapshots
  DROP CONSTRAINT IF EXISTS document_tree_snapshots_source_check;
ALTER TABLE document_tree_snapshots
  ADD CONSTRAINT document_tree_snapshots_source_check CHECK (
    source IN ('mutation', 'backfill', 'restore', 'instantiate', 'migration')
  );
