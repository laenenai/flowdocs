-- FlowDoc template sections, section roles, and soft locks.
--
-- Documents created from a schema-2 template record the schema/workflow/digest
-- versions they were pinned to, the ordered section metadata they were seeded
-- with, and each block's section membership and initial lock state. Existing
-- schema-1 documents keep NULL schema/workflow columns and digest_version 1.
--
-- The status-event and sign-off columns are the workflow seam: later tasks
-- record the transition, ordered guard results, sanitized decision context,
-- and review unit without inferring them from the `event` string. The lock
-- event table is append-only history for `document_blocks.locked`.
--
-- Every statement is idempotent (IF NOT EXISTS) so the versioned runner can
-- adopt an existing installation and rerun cleanly.

ALTER TABLE documents
  ADD COLUMN IF NOT EXISTS template_schema_version integer,
  ADD COLUMN IF NOT EXISTS workflow_id text,
  ADD COLUMN IF NOT EXISTS workflow_version integer,
  ADD COLUMN IF NOT EXISTS digest_version integer NOT NULL DEFAULT 1;

ALTER TABLE document_status_events
  ADD COLUMN IF NOT EXISTS from_state text,
  ADD COLUMN IF NOT EXISTS to_state text,
  ADD COLUMN IF NOT EXISTS transition_id text,
  ADD COLUMN IF NOT EXISTS workflow_id text,
  ADD COLUMN IF NOT EXISTS workflow_version integer,
  ADD COLUMN IF NOT EXISTS guard_results jsonb,
  ADD COLUMN IF NOT EXISTS decision_context jsonb;

ALTER TABLE document_block_signoffs
  ADD COLUMN IF NOT EXISTS workflow_version integer,
  ADD COLUMN IF NOT EXISTS review_unit text NOT NULL DEFAULT 'block';

CREATE TABLE IF NOT EXISTS document_sections (
  document_id         text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  section_key         text NOT NULL,
  ordinal             integer NOT NULL,
  label               jsonb NOT NULL,
  instructions        jsonb,
  lock_override_roles jsonb,
  PRIMARY KEY (document_id, section_key),
  UNIQUE (document_id, ordinal)
);

ALTER TABLE document_blocks
  ADD COLUMN IF NOT EXISTS section_key text,
  ADD COLUMN IF NOT EXISTS readonly boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS locked boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS document_blocks_section_idx
  ON document_blocks (document_id, section_key, ordinal);

CREATE TABLE IF NOT EXISTS document_block_lock_events (
  id          text PRIMARY KEY,
  document_id text NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  block_id    text NOT NULL,
  action      text NOT NULL CHECK (action IN ('unlock', 'lock')),
  actor_id    text NOT NULL,
  actor_name  text NOT NULL,
  reason      text,
  seq         bigint GENERATED ALWAYS AS IDENTITY,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS document_block_lock_events_seq_idx
  ON document_block_lock_events (document_id, block_id, seq DESC);
