-- FlowDoc document workflow: the template a document was created from, the
-- ordered block structure it must satisfy, per-block sign-offs, and the
-- status transition log. Block sign-offs and status events are append-only;
-- "latest" is read through the trailing indexes.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS template_id text,
  ADD COLUMN IF NOT EXISTS template_version text,
  ADD COLUMN IF NOT EXISTS created_by text,
  ADD COLUMN IF NOT EXISTS created_by_name text;

CREATE TABLE IF NOT EXISTS document_blocks (
  document_id  text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id     text NOT NULL,
  position_key text NOT NULL,
  block_type   text NOT NULL,
  ordinal      integer NOT NULL,
  required     boolean NOT NULL,
  label        jsonb NOT NULL,
  instructions jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, block_id),
  UNIQUE (document_id, position_key)
);

CREATE TABLE IF NOT EXISTS document_block_signoffs (
  id               text PRIMARY KEY,
  document_id      text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id         text NOT NULL,
  stage            text NOT NULL DEFAULT 'approval',
  decision         text NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  reviewer_id      text NOT NULL,
  reviewer_name    text NOT NULL,
  content_digest   text NOT NULL,
  template_version text NOT NULL,
  reason           text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_block_signoffs_latest_idx
  ON document_block_signoffs (document_id, block_id, stage, created_at DESC);

CREATE TABLE IF NOT EXISTS document_status_events (
  id              text PRIMARY KEY,
  document_id     text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event           text NOT NULL CHECK (event IN ('submit', 'accept', 'return', 'reopen')),
  actor_id        text NOT NULL,
  actor_name      text NOT NULL,
  reason          text,
  manifest_digest text NOT NULL,
  snapshot        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_status_events_latest_idx
  ON document_status_events (document_id, created_at DESC);

ALTER TABLE comment_threads
  ADD COLUMN IF NOT EXISTS block_id text,
  ADD COLUMN IF NOT EXISTS blocking boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS blocking_marked_by text,
  ADD COLUMN IF NOT EXISTS blocking_marked_at timestamptz;

CREATE INDEX IF NOT EXISTS comment_threads_blocking_idx
  ON comment_threads (document_id, blocking, resolved);
