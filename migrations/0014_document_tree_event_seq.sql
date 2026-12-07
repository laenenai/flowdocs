-- Global replay cursor for the document event stream.
--
-- One SSE connection per tab multiplexes events for several documents, so
-- `tree_version` (per document) cannot be the stream cursor. `event_seq` is
-- the monotonic global cursor used by `Last-Event-ID`; `tree_version` remains
-- the per-document snapshot version.

ALTER TABLE document_tree_events
  ADD COLUMN IF NOT EXISTS event_seq bigint GENERATED ALWAYS AS IDENTITY;

CREATE UNIQUE INDEX IF NOT EXISTS document_tree_events_event_seq_idx
  ON document_tree_events (event_seq);
