-- Append-only history of comment blocking assertions. `comment_threads` keeps
-- blocking / blocking_marked_by / blocking_marked_at as a latest-value cache;
-- this table is the durable audit trail for every set and clear.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly.

-- thread_id deliberately has no foreign key: deleting a thread must not erase
-- the audit of its blocking assertions. The document FK still cascades when
-- the whole document is deleted.
CREATE TABLE IF NOT EXISTS comment_blocking_events (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  thread_id   text NOT NULL,
  blocking    boolean NOT NULL,
  actor_id    text NOT NULL,
  actor_name  text NOT NULL,
  reason      text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS comment_blocking_events_thread_idx
  ON comment_blocking_events (document_id, thread_id, created_at DESC);
