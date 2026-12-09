-- Review/lock transitions and content invalidation need durable stream
-- evidence without advancing tree_version (which would close editing rooms
-- and change optimistic concurrency for a pure review action).
--
-- 1. Multiple events may share one tree_version now; `event_seq` remains the
--    global replay cursor and `(document_id, tree_version)` is no longer
--    unique.
-- 2. `review_only` marks rows that must wake SSE subscribers but must not
--    fence editing rooms.
-- 3. `tree_content_invalidations` is a mandatory transactional outbox written
--    in the same transaction as a section content write. Review/read paths
--    drain it under the tree lock, so an unprocessed edit cannot be used to
--    derive or accept over stale evidence.

ALTER TABLE document_tree_events
  DROP CONSTRAINT IF EXISTS document_tree_events_document_id_tree_version_key;

ALTER TABLE document_tree_events
  ADD COLUMN IF NOT EXISTS review_only boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS document_tree_events_room_head_idx
  ON document_tree_events (document_id, event_seq DESC)
  WHERE review_only = false;

CREATE TABLE IF NOT EXISTS tree_content_invalidations (
  id                 uuid PRIMARY KEY,
  content_document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tree_document_id   text NOT NULL REFERENCES document_trees(document_id) ON DELETE CASCADE,
  node_id            text NOT NULL,
  actor_id           text NOT NULL,
  actor_name         text NOT NULL,
  section_digest     text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  processed_at       timestamptz,
  attempts           integer NOT NULL DEFAULT 0,
  last_error         text
);

CREATE UNIQUE INDEX IF NOT EXISTS tree_content_invalidations_pending_idx
  ON tree_content_invalidations (content_document_id, section_digest)
  WHERE processed_at IS NULL;

CREATE INDEX IF NOT EXISTS tree_content_invalidations_tree_idx
  ON tree_content_invalidations (tree_document_id, created_at)
  WHERE processed_at IS NULL;

-- 0009 installs the role grants for tables that exist at that point. This
-- table is created afterwards, so grant it explicitly: the runtime drains and
-- enqueues the outbox; retention only reads the evidence.
GRANT SELECT,INSERT,UPDATE,DELETE ON tree_content_invalidations
  TO flowdoc_tree_runtime;
GRANT SELECT ON tree_content_invalidations TO flowdoc_tree_retention;
