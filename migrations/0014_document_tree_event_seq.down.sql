DROP INDEX IF EXISTS document_tree_events_event_seq_idx;
ALTER TABLE document_tree_events DROP COLUMN IF EXISTS event_seq;
