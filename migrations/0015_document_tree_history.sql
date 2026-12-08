-- Tree history: immutable snapshots and audit-protecting foreign keys.
--
-- `document_tree_snapshots` stores one frozen structure snapshot per
-- (document, tree_version). The snapshot jsonb is the same shape the API
-- serves; `source` records how the row came to exist (a mutation transaction,
-- the migration backfill, or a restore).
--
-- Tree containers and their audit history outlive the documents row's
-- cascades: deleting a tree container (or the content document of a section)
-- is now blocked at the database level, so history cannot be silently lost.

CREATE TABLE IF NOT EXISTS document_tree_snapshots (
  document_id  text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  tree_version bigint NOT NULL CHECK (tree_version > 0),
  source       text NOT NULL CHECK (source IN ('mutation', 'backfill', 'restore')),
  snapshot     jsonb NOT NULL,
  actor_id     text,
  actor_name   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, tree_version)
);

CREATE INDEX IF NOT EXISTS document_tree_snapshots_history_idx
  ON document_tree_snapshots (document_id, tree_version DESC);

ALTER TABLE document_trees
  DROP CONSTRAINT IF EXISTS document_trees_document_id_fkey;
ALTER TABLE document_trees
  ADD CONSTRAINT document_trees_document_id_fkey
  FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT;

ALTER TABLE document_tree_events
  DROP CONSTRAINT IF EXISTS document_tree_events_document_id_fkey;
ALTER TABLE document_tree_events
  ADD CONSTRAINT document_tree_events_document_id_fkey
  FOREIGN KEY (document_id) REFERENCES document_trees(document_id) ON DELETE RESTRICT;

ALTER TABLE document_nodes
  DROP CONSTRAINT IF EXISTS document_nodes_content_document_id_fkey;
ALTER TABLE document_nodes
  ADD CONSTRAINT document_nodes_content_document_id_fkey
  FOREIGN KEY (content_document_id) REFERENCES documents(id) ON DELETE RESTRICT;

INSERT INTO document_tree_snapshots
  (document_id, tree_version, source, snapshot)
SELECT
  t.document_id,
  t.tree_version,
  'backfill',
  jsonb_build_object(
    'schema', 1,
    'rootId', (
      SELECT n.id FROM document_nodes n
       WHERE n.document_id = t.document_id AND n.parent_id IS NULL
    ),
    'nodes', COALESCE((
      SELECT jsonb_agg(
               jsonb_build_object(
                 'id', n.id,
                 'parentId', n.parent_id,
                 'position', n.position,
                 'kind', n.kind,
                 'label', n.label,
                 'contentDocumentId', n.content_document_id,
                 'acl', n.acl
               )
               ORDER BY n.parent_id NULLS FIRST, n.position, n.id
             )
        FROM document_nodes n
       WHERE n.document_id = t.document_id
    ), '[]'::jsonb)
  )
FROM document_trees t
ON CONFLICT (document_id, tree_version) DO NOTHING;
