-- FlowDoc transfer audit trail and import staging.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly. Audit and staging rows
-- deliberately carry no foreign keys to documents: the audit must survive
-- document deletion, and a staged import row exists before its document
-- does.

CREATE TABLE IF NOT EXISTS flowdoc_transfers (
  id              bigserial PRIMARY KEY,
  request_id      text NOT NULL,
  direction       text NOT NULL CHECK (direction IN ('export','import')),
  status          text NOT NULL CHECK (status IN ('success','failure','denied')),
  error_code      text,
  document_id     text,
  bucket          text NOT NULL,
  key             text,
  actor_id        text NOT NULL,
  profile         text NOT NULL,
  include_history boolean NOT NULL DEFAULT false,
  format_version  integer NOT NULL,
  source_revision bigint,
  archive_sha256  text,
  byte_size       bigint,
  warnings        jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS flowdoc_transfers_document_idx
  ON flowdoc_transfers (document_id, created_at DESC);

CREATE INDEX IF NOT EXISTS flowdoc_transfers_actor_idx
  ON flowdoc_transfers (actor_id, created_at DESC);

-- Investigation support: reconstruct who moved which archive object when.
CREATE INDEX IF NOT EXISTS flowdoc_transfers_object_idx
  ON flowdoc_transfers (bucket, key, created_at DESC);

-- Staging rows let an interrupted import resume or report: the row is
-- written before any content and flips to 'ready' only after the final
-- metadata commit, so the janitor can clean up abandoned 'staging' rows.
CREATE TABLE IF NOT EXISTS flowdoc_imports (
  id              text PRIMARY KEY,
  actor_id        text NOT NULL,
  idempotency_key text,
  bucket          text NOT NULL,
  key             text NOT NULL,
  document_id     text,
  title           text NOT NULL,
  profile         text NOT NULL CHECK (profile IN ('content','archive')),
  include_history boolean NOT NULL DEFAULT false,
  source_revision bigint,
  archive_sha256  text NOT NULL,
  status          text NOT NULL CHECK (status IN ('staging','ready','failed')),
  error_code      text,
  warnings        jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- The janitor sweeps abandoned staging rows by status and age.
CREATE INDEX IF NOT EXISTS flowdoc_imports_status_idx
  ON flowdoc_imports (status, updated_at);

-- An actor's idempotency key identifies at most one import; actors without
-- one are not constrained.
CREATE UNIQUE INDEX IF NOT EXISTS flowdoc_imports_idempotency_idx
  ON flowdoc_imports (actor_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
