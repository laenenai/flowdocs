-- Reverse of 0011_template_sections: drop the lock history, section rows, and
-- every added column, restoring the pre-sections shape. The down file runs
-- before 0010's, so the identity sequence column goes with its table.

DROP INDEX IF EXISTS document_block_lock_events_seq_idx;
DROP TABLE IF EXISTS document_block_lock_events;

DROP INDEX IF EXISTS document_blocks_section_idx;

ALTER TABLE document_blocks
  DROP COLUMN IF EXISTS locked,
  DROP COLUMN IF EXISTS readonly,
  DROP COLUMN IF EXISTS section_key;

DROP TABLE IF EXISTS document_sections;

ALTER TABLE document_block_signoffs
  DROP COLUMN IF EXISTS review_unit,
  DROP COLUMN IF EXISTS workflow_version;

ALTER TABLE document_status_events
  DROP COLUMN IF EXISTS decision_context,
  DROP COLUMN IF EXISTS guard_results,
  DROP COLUMN IF EXISTS workflow_version,
  DROP COLUMN IF EXISTS workflow_id,
  DROP COLUMN IF EXISTS transition_id,
  DROP COLUMN IF EXISTS to_state,
  DROP COLUMN IF EXISTS from_state;

ALTER TABLE documents
  DROP COLUMN IF EXISTS digest_version,
  DROP COLUMN IF EXISTS workflow_version,
  DROP COLUMN IF EXISTS workflow_id,
  DROP COLUMN IF EXISTS template_schema_version;
