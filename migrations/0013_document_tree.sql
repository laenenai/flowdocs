-- Document tree: a content-free structure over section documents.
--
-- A document may become a tree of section nodes. Each node owns its own
-- content document and ACL; the container stores only structure and metadata.
-- Visibility is inherited: a child is visible only when its parent is visible
-- and the child grant allows it. Hidden nodes are omitted from filtered
-- snapshots, never replaced by a placeholder.
--
-- `document_tree_events` is the durable SSE replay log. `tree_version` is the
-- monotonic per-document version and the SSE event id. The move transaction
-- inserts the event and calls pg_notify in the same transaction; Postgres
-- delivers the notification only if the transaction commits.

CREATE TABLE IF NOT EXISTS document_trees (
  document_id  text PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  tree_version bigint NOT NULL DEFAULT 1 CHECK (tree_version > 0),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS document_nodes (
  id                  text PRIMARY KEY,
  document_id         text NOT NULL REFERENCES document_trees(document_id) ON DELETE CASCADE,
  parent_id           text REFERENCES document_nodes(id) ON DELETE CASCADE,
  position            integer NOT NULL CHECK (position >= 0),
  kind                text NOT NULL DEFAULT 'section' CHECK (kind = 'section'),
  label               text NOT NULL,
  content_document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  acl                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- A document has exactly one root. A partial unique index is needed because
-- NULL parent_id values are otherwise distinct to a regular UNIQUE constraint.
CREATE UNIQUE INDEX IF NOT EXISTS document_nodes_one_root_idx
  ON document_nodes (document_id)
  WHERE parent_id IS NULL;

-- Visible siblings have one position each. Root position is not constrained
-- by this index (the root is covered by document_nodes_one_root_idx).
CREATE UNIQUE INDEX IF NOT EXISTS document_nodes_sibling_position_idx
  ON document_nodes (document_id, parent_id, position)
  WHERE parent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS document_nodes_tree_order_idx
  ON document_nodes (document_id, parent_id, position);

CREATE TABLE IF NOT EXISTS document_tree_events (
  id           text PRIMARY KEY,
  document_id  text NOT NULL REFERENCES document_trees(document_id) ON DELETE CASCADE,
  tree_version bigint NOT NULL,
  type         text NOT NULL,
  node_id      text,
  parent_id    text,
  position     integer,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id     text,
  actor_name   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, tree_version)
);

CREATE INDEX IF NOT EXISTS document_tree_events_replay_idx
  ON document_tree_events (document_id, tree_version);
