-- Tree v1 structure: a content-free tree over section documents, section-owned
-- block rows, immutable snapshots, and the durable SSE replay log.
--
-- This file replaces the retired 0008-0016 migrations with their tree-only
-- shapes. There are no document-template columns on `documents`, no blocking
-- columns on `comment_threads`, and no migration blueprint/state columns on
-- `document_trees`. Multi-instance persistence (formerly 0012) is folded in
-- because this is a fresh baseline.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly.

-- Multi-instance persistence: merge state, per-document history ordering, and
-- content fingerprints used to dedupe coalesced remote edits.
ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS created_by_name text,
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

ALTER TABLE comment_threads
  ADD COLUMN IF NOT EXISTS block_id text;

-- A document may become a tree of section nodes. Each node owns its own
-- content document and ACL; the container stores only structure and metadata.
-- Deleting a tree container is blocked at the database level so audit history
-- cannot be silently lost.
CREATE TABLE IF NOT EXISTS document_trees (
  document_id             text PRIMARY KEY REFERENCES documents(id) ON DELETE RESTRICT,
  tree_version            bigint NOT NULL DEFAULT 1 CHECK (tree_version > 0),
  template_id             text,
  template_version        text,
  template_manifest_hash  text,
  accepted_at             timestamptz,
  acceptance_invalidated_at timestamptz,
  closed_at               timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT document_trees_template_pin_check CHECK (
    (template_id IS NULL AND template_version IS NULL AND template_manifest_hash IS NULL)
    OR
    (template_id IS NOT NULL AND template_version IS NOT NULL AND template_manifest_hash IS NOT NULL)
  )
);

CREATE TABLE IF NOT EXISTS document_nodes (
  id                  text PRIMARY KEY,
  document_id         text NOT NULL REFERENCES document_trees(document_id) ON DELETE CASCADE,
  parent_id           text REFERENCES document_nodes(id) ON DELETE CASCADE,
  position            integer NOT NULL CHECK (position >= 0),
  kind                text NOT NULL DEFAULT 'section' CHECK (kind = 'section'),
  label               text NOT NULL,
  content_document_id text REFERENCES documents(id) ON DELETE RESTRICT,
  content             jsonb,
  placement_key       text,
  section_type_key    text,
  acl                 jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT document_nodes_content_kind_check CHECK (
    content IS NULL
    OR (content->>'kind' = 'document' AND content_document_id IS NOT NULL)
    OR (content->>'kind' = 'host' AND content_document_id IS NULL)
  ),
  CONSTRAINT document_nodes_provenance_check CHECK (
    content IS NOT NULL OR (placement_key IS NULL AND section_type_key IS NULL)
  )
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

CREATE TABLE IF NOT EXISTS document_tree_content (
  content_document_id text PRIMARY KEY REFERENCES documents(id) ON DELETE RESTRICT,
  tree_document_id    text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  created_at          timestamptz NOT NULL DEFAULT now(),
  detached_at         timestamptz
);

CREATE INDEX IF NOT EXISTS document_tree_content_tree_idx
  ON document_tree_content (tree_document_id, content_document_id);

CREATE TABLE IF NOT EXISTS document_tree_events (
  id           text PRIMARY KEY,
  document_id  text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  tree_version bigint NOT NULL,
  type         text NOT NULL,
  node_id      text,
  parent_id    text,
  position     integer,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor_id     text,
  actor_name   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  event_seq    bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  UNIQUE (document_id, tree_version)
);

CREATE INDEX IF NOT EXISTS document_tree_events_replay_idx
  ON document_tree_events (document_id, tree_version);

CREATE TABLE IF NOT EXISTS document_tree_snapshots (
  document_id  text NOT NULL REFERENCES document_trees(document_id) ON DELETE RESTRICT,
  tree_version bigint NOT NULL CHECK (tree_version > 0),
  source       text NOT NULL CHECK (source IN ('mutation', 'restore', 'instantiate')),
  snapshot     jsonb NOT NULL,
  actor_id     text,
  actor_name   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, tree_version),
  CONSTRAINT document_tree_snapshots_v1_check CHECK (
    snapshot ? 'kind' AND snapshot ? 'version'
    AND snapshot->>'kind' = 'tree-snapshot'
    AND (snapshot->>'version')::int = 1
  )
);

CREATE INDEX IF NOT EXISTS document_tree_snapshots_history_idx
  ON document_tree_snapshots (document_id, tree_version DESC);

-- Section-owned content blocks materialized per node from the pinned manifest.
-- block_id is the live Lexical id; block_key is the stable manifest identity.
CREATE TABLE IF NOT EXISTS tree_section_blocks (
  tree_document_id text NOT NULL REFERENCES document_trees(document_id) ON DELETE CASCADE,
  node_id          text NOT NULL REFERENCES document_nodes(id) ON DELETE CASCADE,
  block_id         text NOT NULL,
  block_key        text NOT NULL,
  block_type       text NOT NULL,
  ordinal          integer NOT NULL CHECK (ordinal >= 0),
  required         boolean NOT NULL,
  readonly         boolean NOT NULL DEFAULT false,
  locked           boolean NOT NULL DEFAULT false,
  label            jsonb NOT NULL,
  instructions     jsonb,
  placement        text,
  section_type_key text NOT NULL,
  PRIMARY KEY (tree_document_id, node_id, block_id),
  UNIQUE (node_id, block_key)
);
